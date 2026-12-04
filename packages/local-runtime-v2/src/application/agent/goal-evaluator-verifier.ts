import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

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
import { isContextOverflow, streamSimple, type AssistantMessage, type Message, type TextContent, type ToolCall } from '@earendil-works/pi-ai';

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

  // Multi-turn loop: when the evaluator calls tools, execute them locally and feed results back.
  const toolCalls = input.input.tools;
  if (toolCalls && toolCalls.length > 0) {
    return await runEvaluatorWithToolLoop({
      callInput: input.input,
      llm,
      nowMs: input.nowMs,
      tools: toolCalls,
      systemPrompt: input.input.systemPrompt || (await loadGoalPrompt()),
      userPrompt: input.input.userPrompt,
      images: input.input.images ? [...input.input.images] : undefined,
    });
  }

  try {
    const final = await requestEvaluatorModel(input, requestPayloadTransform);
    return evaluateFinalMessage(final, llm.model.contextWindow, input.input.signal);
  } catch (error) {
    throw classifyEvaluatorCallError(input.input.signal, error);
  }
}

/**
 * Multi-turn evaluator that executes read-only tools locally and feeds results back to the model.
 * The loop runs until the model produces a final verdict (stopReason === 'stop') or errors out.
 *
 * We keep conversation history as UserMessage + ToolResultMessage only — we cannot construct
 * AssistantMessage objects (they require provider-specific fields). Assistant text is accumulated
 * in a separate variable and prepended to the first tool result so the model sees its own
 * reasoning before each tool response.
 */
async function runEvaluatorWithToolLoop(args: {
  readonly callInput: EvaluatorModelCallInput;
  readonly llm: LocalResolvedModelConfig;
  readonly nowMs?: () => number;
  readonly tools: readonly { name: string; description: string; parameters: Record<string, unknown> }[];
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly images?: { data: string; mimeType: string }[];
}): Promise<EvaluatorModelCallResult> {
  const { llm, tools, nowMs } = args;
  const input = args.callInput;
  const toolNameSet = new Set(tools.map((t) => t.name));
  const conversationHistory: Message[] = [
    {
      role: 'user',
      content: args.images?.length
        ? [
            { type: 'text' as const, text: args.userPrompt },
            ...args.images.map((img) => ({ type: 'image' as const, ...img })),
          ]
        : args.userPrompt,
      timestamp: nowMs ? nowMs() : Date.now(),
    },
  ];
  const assistantHistory: AssistantMessage[] = [];
  let accumulatedAssistantText = '';

  for (let turn = 0; turn < MAX_EVALUATOR_TOOL_TURNS; turn += 1) {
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
      },
    );
    const lastFinal = await response.result();
    assistantHistory.push(lastFinal);

    if (lastFinal.stopReason === 'stop') {
      return evaluateFinalMessage(lastFinal, llm.model.contextWindow, input.signal);
    }
    if (lastFinal.stopReason === 'error' || lastFinal.stopReason === 'aborted') {
      throw classifyEvaluatorCallError(
        input.signal,
        new EvaluatorModelCallError(
          lastFinal.stopReason === 'aborted' ? 'aborted' : 'api_error',
          lastFinal.errorMessage ?? `Evaluator model stopped with ${lastFinal.stopReason}.`,
          0,
          true,
        ),
      );
    }
    if (lastFinal.stopReason === 'toolUse') {
      const toolCalls = lastFinal.content.flatMap((part: unknown) => {
    if (typeof part === 'object' && part !== null && 'type' in part && (part as Record<string, unknown>).type === 'toolCall') {
      return [{ id: (part as Record<string, unknown>).id as string, name: (part as Record<string, unknown>).name as string, arguments: (part as Record<string, unknown>).arguments as Record<string, unknown> }];
    }
    return [];
  });
      if (toolCalls.length === 0) {
        throw new EvaluatorModelCallError(
          'api_error',
          'Evaluator stopped with toolUse but no tool calls found.',
          0,
          true,
        );
      }
      // Extract assistant reasoning text
      const assistantText = lastFinal.content
        .flatMap((part: unknown) => {
          if (typeof part === 'object' && part !== null && 'type' in part && 'text' in part) {
            const t = (part as Record<string, unknown>).type as string;
            if (t === 'text' || t === 'reasoning') return [(part as Record<string, unknown>).text as string];
          }
          return [];
        })
        .join('\n');
      if (assistantText) accumulatedAssistantText += assistantText + '\n';

      // Execute each tool call locally, prepending accumulated reasoning to first result
      for (let i = 0; i < toolCalls.length; i += 1) {
        const call = toolCalls[i];
        let toolContent: string;
        let isError = false;

        if (!toolNameSet.has(call.name)) {
          toolContent = `Tool "${call.name}" is not available to the evaluator.`;
          isError = true;
        } else {
          const result = await executeVerifierTool(call.name, call.arguments);
          toolContent = result.content;
          isError = result.isError;
        }

        // Prepend accumulated assistant reasoning to the first tool result
        if (i === 0 && accumulatedAssistantText) {
          toolContent = `[Previous evaluator reasoning]\n${accumulatedAssistantText.trim()}\n\n[Tool result for "${call.name}"]\n${toolContent}`;
        }

        conversationHistory.push({
          role: 'toolResult',
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: 'text' as const, text: toolContent }],
          isError,
          timestamp: nowMs ? nowMs() : Date.now(),
        });
      }
    }
  }

  throw new EvaluatorModelCallError(
    'api_error',
    'Evaluator exceeded maximum tool-use turns.',
    assistantHistory.flatMap((msg) => summarizeCommittedPiGoalUsage([msg])).reduce((t, u) => t + u.tokens, 0),
    true,
  );
}

/** Execute a read-only verifier tool and return its output. */
async function executeVerifierTool(
  name: string,
  arguments_: Record<string, unknown>,
): Promise<{ content: string; isError: boolean }> {
  try {
    switch (name) {
      case 'read_file': {
        const path = arguments_.path;
        if (typeof path !== 'string') {
          return { content: 'read_file requires a string "path" argument.', isError: true };
        }
        const content = await readFile(path, 'utf8');
        const maxChars = 32_000;
        if (content.length > maxChars) {
          return {
            content: `[File truncated: ${content.length} chars → showing first ${maxChars}]\n${content.slice(0, maxChars)}\n…`,
            isError: false,
          };
        }
        return { content, isError: false };
      }
      case 'grep_file': {
        const path = arguments_.path;
        const pattern = arguments_.pattern;
        if (typeof path !== 'string' || typeof pattern !== 'string') {
          return { content: 'grep_file requires string "path" and "pattern" arguments.', isError: true };
        }
        const stat = await import('node:fs').then((fs) => fs.statSync(path));
        if (stat.isDirectory()) {
          // Recursive grep via shell
          const { execSync } = await import('node:child_process');
          const result = execSync(`grep -r -n -E --include='*' ${escapeShellArg(pattern)} ${escapeShellArg(path)}`, {
            encoding: 'utf8',
            maxBuffer: 2_000_000,
          });
          const maxLines = 100;
          const lines = result.split('\n');
          return {
            content: lines.length > maxLines
              ? lines.slice(0, maxLines).join('\n') + `\n… (${lines.length - maxLines} more matches)`
              : result,
            isError: false,
          };
        } else {
          const { execSync } = await import('node:child_process');
          const result = execSync(`grep -n -E ${escapeShellArg(pattern)} ${escapeShellArg(path)}`, {
            encoding: 'utf8',
            maxBuffer: 2_000_000,
          });
          const maxLines = 50;
          const lines = result.split('\n');
          return {
            content: lines.length > maxLines
              ? lines.slice(0, maxLines).join('\n') + `\n… (${lines.length - maxLines} more matches)`
              : result,
            isError: false,
          };
        }
      }
      case 'list_dir': {
        const dirPath = (typeof arguments_.path === 'string' && arguments_.path) || '.';
        const { execSync } = await import('node:child_process');
        const result = execSync(`ls -la ${escapeShellArg(dirPath)}`, { encoding: 'utf8' });
        return { content: result, isError: false };
      }
      case 'shell': {
        const command = arguments_.command;
        if (typeof command !== 'string') {
          return { content: 'shell requires a string "command" argument.', isError: true };
        }
        // Safety: reject any write/mutate command
        const forbiddenPatterns = [
          /\b(cat\s+-\w*|echo|printf)\s.*>\s*/, // redirection write
          /\b(mkdir|rm|rmdir|mv|cp|touch|chmod|chown|ln)\b/,
          /\b(npm\s+install|pip\s+install|apt-get\s+install|yum\s+install)\b/,
          /\b(dd|truncate|truncate|shred|mkfs)\b/,
        ];
        for (const pat of forbiddenPatterns) {
          if (pat.test(command)) {
            return {
              content: `Shell command rejected: write/mutate operations are not allowed for the verifier. Command: "${command}"`,
              isError: true,
            };
          }
        }
        const { execSync } = await import('node:child_process');
        const result = execSync(command, {
          encoding: 'utf8',
          maxBuffer: 2_000_000,
          timeout: 15_000,
        });
        const maxChars = 16_000;
        if (result.length > maxChars) {
          return {
            content: `[Output truncated: ${result.length} chars → showing first ${maxChars}]\n${result.slice(0, maxChars)}\n…`,
            isError: false,
          };
        }
        return { content: result, isError: false };
      }
      default:
        return { content: `Unknown tool: ${name}`, isError: true };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { content: `Tool execution error: ${message}`, isError: true };
  }
}

function escapeShellArg(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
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
