import { constants } from 'node:fs';
import { open, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep, win32 } from 'node:path';

import {
  createEvaluatorVerifierAdapter,
  EvaluatorModelCallError,
  VerificationDispatchError,
  type EvaluatorModelCallInput,
  type EvaluatorModelCallResult,
  type EvaluatorModelPort,
  type EvaluatorRouteIdentity,
  type VerificationAttempt,
  type VerificationUsage,
  type VerifierPort,
} from '@alran/goal';
import { GOAL_CONFIG_DEFAULTS, resolveModelCallRoute } from '@alran/config';
import { isContextOverflow, streamSimple, type AssistantMessage, type Message, type ToolCall } from '@earendil-works/pi-ai';

import {
  parseSourceQualifiedModelKey,
  resolveLegacyAlranModel,
  type LocalConversationRuntimeConfig,
  type LocalResolvedModelConfig,
} from '../../service/model-system/index.js';
import {
  isTaskSession,
  summarizeCommittedPiGoalUsage,
  type SessionRecord,
} from '../../service/session-system/index.js';
import {
  buildLocalTurnPayloadTransform,
  type AgentExecutionSnapshot,
  type ProductionAgentPreparation,
  type ProductionAgentProductCapabilities,
} from '../../service/turn-system/index.js';

const GOAL_PROMPT_PATH = resolve(
  import.meta.url,
  '../../../assets/agents/_default/prompt-goal.md'
);

const MAX_EVALUATOR_TOOL_TURNS = 10;

let goalPromptCache: string | undefined;

export async function loadGoalPrompt(): Promise<string> {
  if (goalPromptCache) return goalPromptCache;
  try {
    goalPromptCache = await readFile(GOAL_PROMPT_PATH, 'utf8');
  } catch {
    goalPromptCache = '';
  }
  return goalPromptCache;
}

export interface GoalEvaluatorVerifierOptions {
  readonly sessions: {
    getExecutionSnapshot(sessionId: string): Promise<SessionRecord | undefined>;
  };
  readonly agents: ProductionAgentProductCapabilities['agents'];
  readonly preparation: ProductionAgentPreparation;
  readonly config: () => LocalConversationRuntimeConfig;
  readonly tuiProductPolicy?: boolean;
  readonly nowMs?: () => number;
}

/**
 * Bridges the v1 Goal owner to one fresh v2 model request. Model resolution and
 * credentials remain owned by the same production preparation path as worker Turns.
 */
export function createGoalEvaluatorVerifier(options: GoalEvaluatorVerifierOptions): VerifierPort {
  return {
    async dispatch(attempt, signal) {
      const config = options.config();
      const policy = config.goal?.evaluator;
      if (policy && policy.modelPolicy !== 'same-route-small-fast') {
        throw routeUnavailable('The configured Goal evaluator model policy is unsupported.');
      }
      const model = await resolveEvaluatorModelPort(options, config, attempt);
      return createEvaluatorVerifierAdapter({
        model,
        maxTokens: Math.min(
          positiveInteger(attempt.maxTokens, GOAL_CONFIG_DEFAULTS.evaluator.maxTokens),
          positiveInteger(policy?.maxTokens, GOAL_CONFIG_DEFAULTS.evaluator.maxTokens),
        ),
        timeoutSeconds: positiveInteger(
          policy?.timeoutSeconds,
          GOAL_CONFIG_DEFAULTS.evaluator.timeoutSeconds,
        ),
        maxRetries: nonNegativeInteger(
          policy?.maxRetries,
          GOAL_CONFIG_DEFAULTS.evaluator.maxRetries,
        ),
        ...(options.nowMs ? { nowMs: options.nowMs } : {}),
      }).dispatch(attempt, signal);
    },
  };
}

async function resolveEvaluatorModelPort(
  options: GoalEvaluatorVerifierOptions,
  config: LocalConversationRuntimeConfig,
  attempt: VerificationAttempt,
): Promise<EvaluatorModelPort> {
  const worker = parseSourceQualifiedModelKey(attempt.workerModelKey);
  try {
    const candidate = resolveEvaluatorModelSelection(config);
    if (!worker || !candidate) {
      throw routeUnavailable('The worker or small-fast evaluator model identity is unavailable.');
    }
    const workerRoute = routeIdentity(config, worker.providerId);
    const evaluatorRoute = routeIdentity(config, candidate.providerId);
    if (!sameDataRoute(workerRoute, evaluatorRoute)) {
      throw routeUnavailable('The configured small-fast model is not on the worker data route.');
    }
    const session = await options.sessions.getExecutionSnapshot(attempt.sessionId);
    if (!session) throw new Error(`Evaluator Session not found: ${attempt.sessionId}`);
    const agent = await getSessionAgentSnapshot(options.agents, session);
    if (!agent) throw new Error(`Evaluator Agent not found: ${session.agentName}`);
    const agentConfig = await options.preparation.buildAgentConfig({
      session,
      agent,
      model: {
        provider_id: candidate.providerId,
        model_id: candidate.modelId,
        thinking: {},
      },
      isSessionFirstTurn: false,
    });
    const llm = await options.preparation.resolveModel({
      sessionId: attempt.sessionId,
      turnId: `${attempt.turnId}:goal-evaluator`,
      agentConfig,
    });
    return {
      workerRoute,
      evaluatorRoute,
      call: (input) =>
        callEvaluatorModel({
          input,
          agentConfig: { ...agentConfig },
          llm,
          workspaceRoot: session.workspaceDir,
          nowMs: options.nowMs,
        }),
    };
  } catch (error) {
    if (error instanceof VerificationDispatchError) throw error;
    throw routeUnavailable(
      'The same-route small-fast evaluator model could not be resolved.',
      error,
    );
  }
}

function resolveEvaluatorModelSelection(config: LocalConversationRuntimeConfig) {
  const configured = parseSourceQualifiedModelKey(config.defaultLightModel ?? config.defaultModel);
  if (!configured) return configured;
  return resolveLegacyAlranModel(config, configured) ?? configured;
}

async function callEvaluatorModel(input: {
  readonly input: EvaluatorModelCallInput;
  readonly agentConfig: Readonly<Record<string, unknown>>;
  readonly llm: LocalResolvedModelConfig;
  readonly workspaceRoot: string;
  readonly nowMs?: () => number;
}): Promise<EvaluatorModelCallResult> {
  const { llm } = input;
  if (input.input.images?.length && !llm.model.input.includes('image')) {
    throw new EvaluatorModelCallError(
      'api_error',
      'The configured Goal evaluator model does not support screenshot input.',
      0,
      false,
    );
  }
  const requestPayloadTransform = buildLocalTurnPayloadTransform(input.agentConfig, {
    thinkingLevel: 'off',
    ...(llm.thinkingRequestPatch ? { thinkingRequestPatch: llm.thinkingRequestPatch } : {}),
    signal: input.input.signal,
  });

  try {
    if (input.input.tools.length > 0) {
      return await runEvaluatorWithToolLoop({
        callInput: input.input,
        llm,
        nowMs: input.nowMs,
        tools: input.input.tools,
        systemPrompt: input.input.systemPrompt || (await loadGoalPrompt()),
        userPrompt: input.input.userPrompt,
        images: input.input.images ? [...input.input.images] : undefined,
        workspaceRoot: input.workspaceRoot,
        requestPayloadTransform,
      });
    }
    const final = await requestEvaluatorModel(input, requestPayloadTransform);
    return evaluateFinalMessage(final, llm.model.contextWindow, input.input.signal);
  } catch (error) {
    throw classifyEvaluatorCallError(input.input.signal, error);
  }
}

/**
 * Execute structured read-only tools against the settled Session workspace.
 * The workspace root comes from the host-owned Session record, never from
 * model-controlled tool arguments.
 */
export async function runEvaluatorWithToolLoop(args: {
  readonly callInput: EvaluatorModelCallInput;
  readonly llm: LocalResolvedModelConfig;
  readonly nowMs?: () => number;
  readonly tools: EvaluatorModelCallInput['tools'];
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly images?: { data: string; mimeType: string }[];
  readonly workspaceRoot: string;
  readonly requestPayloadTransform: ReturnType<typeof buildLocalTurnPayloadTransform>;
}): Promise<EvaluatorModelCallResult> {
  const { llm, tools, nowMs } = args;
  const input = args.callInput;
  const toolNameSet = new Set(tools.map((tool) => tool.name));
  const conversationHistory: Message[] = [
    {
      role: 'user',
      content: args.images?.length
        ? [
            { type: 'text' as const, text: args.userPrompt },
            ...args.images.map((image) => ({ type: 'image' as const, ...image })),
          ]
        : args.userPrompt,
      timestamp: nowMs ? nowMs() : Date.now(),
    },
  ];
  const assistantHistory: AssistantMessage[] = [];

  for (let turn = 0; turn < MAX_EVALUATOR_TOOL_TURNS; turn += 1) {
    if (input.signal.aborted) {
      throw abortReason(input.signal, input.signal.reason);
    }
    const response = await (llm.streamFn ?? streamSimple)(
      llm.model,
      {
        systemPrompt: args.systemPrompt,
        messages: conversationHistory,
        tools: [...tools],
      },
      {
        ...(llm.apiKey ? { apiKey: llm.apiKey } : {}),
        ...(llm.headers ? { headers: { ...llm.headers } } : {}),
        maxTokens: input.maxTokens,
        timeoutMs: input.timeoutMs,
        maxRetries: 0,
        signal: input.signal,
        onPayload: args.requestPayloadTransform,
      },
    );
    const assistantMessage = await response.result();
    assistantHistory.push(assistantMessage);

    if (assistantMessage.stopReason === 'stop' || assistantMessage.stopReason === 'length') {
      const finalResult = evaluateFinalMessage(
        assistantMessage,
        llm.model.contextWindow,
        input.signal,
      );
      const samples = assistantHistory.map((message) =>
        summarizeCommittedPiGoalUsage([message]),
      );
      const incomplete = samples.length === 0 || samples.some((sample) => sample.incomplete);
      return {
        ...finalResult,
        tokens: incomplete ? null : samples.reduce((total, sample) => total + sample.tokens, 0),
        incomplete,
      };
    }
    if (assistantMessage.stopReason === 'error' || assistantMessage.stopReason === 'aborted') {
      throw new EvaluatorModelCallError(
        assistantMessage.stopReason === 'aborted' ? 'aborted' : 'api_error',
        assistantMessage.errorMessage ??
          'Evaluator model stopped with ' + assistantMessage.stopReason + '.',
        null,
        true,
      );
    }
    if (assistantMessage.stopReason !== 'toolUse') {
      throw new EvaluatorModelCallError(
        'api_error',
        'Evaluator returned unsupported stop reason: ' + assistantMessage.stopReason + '.',
        null,
        true,
      );
    }

    const toolCalls: ToolCall[] = assistantMessage.content.filter(
      (part): part is ToolCall => part.type === 'toolCall',
    );
    if (toolCalls.length === 0) {
      throw new EvaluatorModelCallError(
        'api_error',
        'Evaluator stopped with toolUse but no tool calls were returned.',
        null,
        true,
      );
    }

    // Keep the assistant declaration paired with the results for every call id.
    conversationHistory.push(assistantMessage);
    for (const call of toolCalls) {
      const result = toolNameSet.has(call.name)
        ? await executeVerifierFileTool(call.name, call.arguments, args.workspaceRoot)
        : {
            content: 'Tool "' + call.name + '" is not available to the evaluator.',
            isError: true,
          };
      conversationHistory.push({
        role: 'toolResult',
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: 'text' as const, text: result.content }],
        isError: result.isError,
        timestamp: nowMs ? nowMs() : Date.now(),
      });
    }
  }

  const samples = assistantHistory.map((message) => summarizeCommittedPiGoalUsage([message]));
  const incomplete = samples.length === 0 || samples.some((sample) => sample.incomplete);
  throw new EvaluatorModelCallError(
    'api_error',
    'Evaluator exceeded maximum tool-use turns.',
    incomplete ? null : samples.reduce((total, sample) => total + sample.tokens, 0),
    incomplete,
  );
}

async function requestEvaluatorModel(
  input: Parameters<typeof callEvaluatorModel>[0],
  requestPayloadTransform: ReturnType<typeof buildLocalTurnPayloadTransform>,
): Promise<AssistantMessage> {
  const systemPrompt = input.input.systemPrompt || (await loadGoalPrompt());
  const response = await (input.llm.streamFn ?? streamSimple)(
    input.llm.model,
    {
      systemPrompt,
      messages: [
        {
          role: 'user',
          content: input.input.images?.length
            ? [
                { type: 'text', text: input.input.userPrompt },
                ...input.input.images.map((image) => ({ type: 'image' as const, ...image })),
              ]
            : input.input.userPrompt,
          timestamp: (input.nowMs ?? Date.now)(),
        },
      ],
      tools: [...input.input.tools],
    },
    {
      ...(input.llm.apiKey ? { apiKey: input.llm.apiKey } : {}),
      ...(input.llm.headers ? { headers: { ...input.llm.headers } } : {}),
      maxTokens: input.input.maxTokens,
      timeoutMs: input.input.timeoutMs,
      maxRetries: 0,
      signal: input.input.signal,
      onPayload: requestPayloadTransform,
    },
  );
  return response.result();
}

function classifyEvaluatorCallError(signal: AbortSignal, error: unknown): Error {
  // The adapter owns the distinction between its parent AbortSignal and its
  // private timeout signal. Preserve an untyped abort so it can classify it.
  if (signal.aborted) return abortReason(signal, error);
  if (error instanceof EvaluatorModelCallError) return error;
  if (isExplicitInputTooLargeError(error)) {
    return new EvaluatorModelCallError(
      'input_too_large',
      'Evaluator input exceeded the model context window.',
      null,
      true,
      { cause: error },
    );
  }
  return new EvaluatorModelCallError(
    'api_error',
    error instanceof Error ? error.message : 'Evaluator model request failed.',
    null,
    true,
    { cause: error },
  );
}

function evaluateFinalMessage(
  final: AssistantMessage,
  contextWindow: number,
  signal: AbortSignal,
): EvaluatorModelCallResult {
  const usage = summarizeCommittedPiGoalUsage([final]);
  const tokens = usage.incomplete ? null : usage.tokens;
  if (isFinalContextOverflow(final, contextWindow)) {
    throw new EvaluatorModelCallError(
      'input_too_large',
      final.errorMessage ?? 'Evaluator input exceeded the model context window.',
      tokens,
      usage.incomplete,
    );
  }
  if (signal.aborted) throw abortReason(signal, final.errorMessage);
  if (final.stopReason === 'aborted') {
    throw new EvaluatorModelCallError(
      'aborted',
      final.errorMessage ?? 'Evaluator model request was aborted.',
      tokens,
      usage.incomplete,
    );
  }
  if (final.stopReason === 'error' || final.stopReason === 'toolUse') {
    throw new EvaluatorModelCallError(
      'api_error',
      final.errorMessage ?? `Evaluator model stopped with ${final.stopReason}.`,
      tokens,
      usage.incomplete,
    );
  }
  return {
    text: final.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(''),
    tokens,
    incomplete: usage.incomplete,
  };
}

function isFinalContextOverflow(final: AssistantMessage, contextWindow: number): boolean {
  const usage = Reflect.get(final, 'usage');
  if (usage && typeof usage === 'object') return isContextOverflow(final, contextWindow);
  return final.stopReason === 'error' && isExplicitInputTooLargeError(final.errorMessage);
}

function routeIdentity(
  config: LocalConversationRuntimeConfig,
  providerId: string,
): EvaluatorRouteIdentity {
  const kind = resolveModelCallRoute(config, providerId);
  return kind === 'custom_provider' || kind === 'configured_provider'
    ? { kind, providerId }
    : { kind };
}

function sameDataRoute(worker: EvaluatorRouteIdentity, evaluator: EvaluatorRouteIdentity): boolean {
  // Keep aligned with @alran/goal's model-port route check; this v2 seam compares two identities
  // before a model port exists, so merging the helpers would weaken their distinct input contracts.
  if (worker.kind !== evaluator.kind) return false;
  return worker.kind !== 'custom_provider' && worker.kind !== 'configured_provider'
    ? true
    : Boolean(worker.providerId) && worker.providerId === evaluator.providerId;
}

function getSessionAgentSnapshot(
  agents: ProductionAgentProductCapabilities['agents'],
  session: SessionRecord,
): Promise<AgentExecutionSnapshot | undefined> {
  return agents.getExecutionSnapshot(session.agentName, {
    sessionId: session.sessionId,
    ...(session.appMode ? { appMode: session.appMode } : {}),
    sessionKind: isTaskSession(session) ? 'task' : session.sessionKind,
  });
}

function routeUnavailable(message: string, cause?: unknown): VerificationDispatchError {
  return new VerificationDispatchError('route_unavailable', message, emptyUsage(), {
    cause,
  });
}

function emptyUsage(): VerificationUsage {
  return { tokens: 0, activeSeconds: 0, incomplete: false };
}

function abortReason(signal: AbortSignal, fallback: unknown): Error {
  if (signal.reason instanceof Error) return signal.reason;
  if (fallback instanceof Error) return fallback;
  return new Error('Evaluator model request was aborted.');
}

function isExplicitInputTooLargeError(error: unknown): boolean {
  if (typeof error === 'string') {
    return /context window|context length|input too large|request too large|prompt is too long/iu.test(
      error,
    );
  }
  if (!error || typeof error !== 'object') return false;
  const code = Reflect.get(error, 'code');
  if (
    typeof code === 'string' &&
    /(?:context|input|request).*(?:large|length|window)/iu.test(code)
  ) {
    return true;
  }
  const message = error instanceof Error ? error.message : '';
  return /context window|context length|input too large|request too large|prompt is too long/iu.test(
    message,
  );
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function nonNegativeInteger(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

const VERIFIER_MAX_READ_BYTES = 128 * 1024;
const VERIFIER_MAX_GREP_FILE_BYTES = 512 * 1024;
const VERIFIER_MAX_GREP_FILES = 2_000;
const VERIFIER_MAX_GREP_MATCHES = 100;
const VERIFIER_MAX_LIST_ENTRIES = 200;
const VERIFIER_MAX_OUTPUT_CHARS = 16_000;
const VERIFIER_IGNORED_DIRECTORIES = new Set([
  '.git',
  '.hg',
  '.svn',
  '.next',
  '.turbo',
  'build',
  'dist',
  'node_modules',
]);

/**
 * Executes structured read-only file tools inside the settled Session
 * workspace. Paths are workspace-relative and canonicalized before access;
 * no shell or subprocess is involved.
 */
export async function executeVerifierFileTool(
  name: string,
  arguments_: Record<string, unknown>,
  workspaceRoot: string,
): Promise<{ readonly content: string; readonly isError: boolean }> {
  try {
    switch (name) {
      case 'read_file': {
        const target = await resolveVerifierWorkspacePath(workspaceRoot, arguments_.path);
        const metadata = await stat(target);
        if (!metadata.isFile()) {
          return { content: 'read_file can only read a regular file.', isError: true };
        }
        const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
        const handle = await open(target, flags);
        let buffer: Buffer;
        try {
          buffer = Buffer.alloc(Math.min(metadata.size, VERIFIER_MAX_READ_BYTES));
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          buffer = buffer.subarray(0, bytesRead);
        } finally {
          await handle.close();
        }
        const content = buffer.toString('utf8');
        return {
          content: metadata.size > buffer.length
            ? '[File truncated to the first ' + buffer.length + ' bytes]\n' + content
            : content,
          isError: false,
        };
      }
      case 'grep_file': {
        const target = await resolveVerifierWorkspacePath(workspaceRoot, arguments_.path);
        const pattern = arguments_.pattern;
        if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 500) {
          return {
            content: 'grep_file requires a non-empty literal pattern of at most 500 characters.',
            isError: true,
          };
        }
        const root = await realpath(workspaceRoot);
        const metadata = await stat(target);
        const matches: string[] = [];
        let filesScanned = 0;
        const inspectFile = async (filePath: string): Promise<void> => {
          if (filesScanned >= VERIFIER_MAX_GREP_FILES || matches.length >= VERIFIER_MAX_GREP_MATCHES) return;
          const fileMetadata = await stat(filePath);
          if (!fileMetadata.isFile() || fileMetadata.size > VERIFIER_MAX_GREP_FILE_BYTES) return;
          filesScanned += 1;
          const content = await readFile(filePath, 'utf8');
          if (content.includes('\0')) return;
          const relativePath = relative(root, filePath).split(sep).join('/');
          const lines = content.split(/\r?\n/u);
          for (let index = 0; index < lines.length; index += 1) {
            const line = lines[index] ?? '';
            if (!line.includes(pattern)) continue;
            matches.push(relativePath + ':' + (index + 1) + ': ' + line);
            if (matches.length >= VERIFIER_MAX_GREP_MATCHES) break;
          }
        };

        if (metadata.isFile()) {
          await inspectFile(target);
        } else if (metadata.isDirectory()) {
          const pending = [target];
          while (
            pending.length > 0 &&
            filesScanned < VERIFIER_MAX_GREP_FILES &&
            matches.length < VERIFIER_MAX_GREP_MATCHES
          ) {
            const directory = pending.pop();
            if (!directory) continue;
            const entries = await readdir(directory, { withFileTypes: true });
            for (const entry of entries) {
              if (matches.length >= VERIFIER_MAX_GREP_MATCHES || filesScanned >= VERIFIER_MAX_GREP_FILES) break;
              const childPath = resolve(directory, entry.name);
              if (entry.isSymbolicLink()) continue;
              if (entry.isDirectory()) {
                if (!VERIFIER_IGNORED_DIRECTORIES.has(entry.name)) pending.push(childPath);
              } else if (entry.isFile()) {
                await inspectFile(childPath);
              }
            }
          }
        } else {
          return { content: 'grep_file requires a regular file or directory.', isError: true };
        }

        const suffix = filesScanned >= VERIFIER_MAX_GREP_FILES
          ? '\n[Search stopped after ' + VERIFIER_MAX_GREP_FILES + ' files]'
          : matches.length >= VERIFIER_MAX_GREP_MATCHES
            ? '\n[Results capped at ' + VERIFIER_MAX_GREP_MATCHES + ' matches]'
            : '';
        const content = matches.length > 0 ? matches.join('\n') + suffix : 'No matches found.';
        return {
          content: content.length > VERIFIER_MAX_OUTPUT_CHARS
            ? content.slice(0, VERIFIER_MAX_OUTPUT_CHARS) + '\n[Output truncated]'
            : content,
          isError: false,
        };
      }
      case 'list_dir': {
        const requestedPath = arguments_.path === undefined ? '.' : arguments_.path;
        const target = await resolveVerifierWorkspacePath(workspaceRoot, requestedPath);
        const metadata = await stat(target);
        if (!metadata.isDirectory()) {
          return { content: 'list_dir requires a directory.', isError: true };
        }
        const entries = await readdir(target, { withFileTypes: true });
        const listing = entries
          .sort((left, right) => left.name.localeCompare(right.name))
          .slice(0, VERIFIER_MAX_LIST_ENTRIES)
          .map((entry) => {
            const kind = entry.isSymbolicLink()
              ? 'symlink (not followed)'
              : entry.isDirectory()
                ? 'directory'
                : entry.isFile()
                  ? 'file'
                  : 'other';
            return kind + '\t' + entry.name;
          });
        const truncated = entries.length > VERIFIER_MAX_LIST_ENTRIES
          ? '\n[Listing capped at ' + VERIFIER_MAX_LIST_ENTRIES + ' entries]'
          : '';
        return { content: listing.join('\n') + truncated, isError: false };
      }
      default:
        return { content: 'Unknown verifier file tool "' + name + '".', isError: true };
    }
  } catch {
    // Do not leak absolute host paths or filesystem details into model context.
    return {
      content: 'The requested path could not be accessed inside the current Goal workspace.',
      isError: true,
    };
  }
}

async function resolveVerifierWorkspacePath(
  workspaceRoot: string,
  requestedPath: unknown,
): Promise<string> {
  if (typeof requestedPath !== 'string' || requestedPath.trim().length === 0) {
    throw new TypeError('A non-empty workspace-relative path is required.');
  }
  const candidate = requestedPath.trim();
  if (
    candidate.includes('\0') ||
    isAbsolute(candidate) ||
    win32.isAbsolute(candidate) ||
    candidate.split(/[\\/]+/u).includes('..')
  ) {
    throw new TypeError('Only workspace-relative paths are allowed.');
  }
  const root = await realpath(workspaceRoot);
  if (!(await stat(root)).isDirectory()) throw new TypeError('Workspace root is not a directory.');
  const resolved = resolve(root, candidate);
  assertVerifierPathWithinWorkspace(root, resolved);
  const canonical = await realpath(resolved);
  assertVerifierPathWithinWorkspace(root, canonical);
  return canonical;
}

function assertVerifierPathWithinWorkspace(root: string, candidate: string): void {
  const relativePath = relative(root, candidate);
  if (
    relativePath === '..' ||
    relativePath.startsWith('..' + sep) ||
    isAbsolute(relativePath)
  ) {
    throw new TypeError('Path escapes the current Goal workspace.');
  }
}
