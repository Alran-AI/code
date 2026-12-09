import { randomUUID } from 'node:crypto';

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { DEFAULT_COMPACTION_SETTINGS } from '@earendil-works/pi-coding-agent/compaction';
import {
  keepsRequestImages,
  listRequestImages,
  type PiBeforeLlmCallHook,
  type PiTurnRunnerLogger,
} from '@alran/agent-core/pi-turn-runner';
import { resolveCompactionTokenBudget, withoutThinking } from '@alran/context-manager';

import type {
  AutomaticContextCompactionInput,
  AutomaticContextCompactionProbe,
  AutomaticContextCompactor as AutomaticContextCompactorPort,
  ContextCompactionHooks,
  ContextCompactionResult,
  PromptSnapshotSource,
} from '../agent-host/contracts.js';
import {
  compactContext,
  type CheckpointSession,
  type CompactContextDecision,
  type CompactContextInput,
} from './algorithm/compact-context.js';
import {
  ToolResultArchiver,
  type ToolResultCompactionCandidate,
  type ToolResultImageArchive,
} from './algorithm/tool-result-archiver.js';
import {
  checkpointGenerationObservers,
  createCheckpointSession,
} from './execution/checkpoint-provider.js';
import { resolveCheckpointSharedPrefix } from './execution/checkpoint-shared-prefix.js';
import { checkpointMaxOutputTokens } from './execution/checkpoint-prompt.js';
import { projectRequestMedia } from './execution/request-media-projection.js';
import { createLocalContextFootprintMeasurer } from './execution/local-context-footprint.js';
import { ContextUsageAnchorState } from './execution/usage-anchor.js';
import type { EarlierFilesResolver, SubagentCheckpointStateSource } from './contracts.js';

interface AutomaticContextCompactorDependencies {
  readonly toolResultArchiver?: ToolResultArchiver;
  readonly promptSnapshots?: PromptSnapshotSource;
  /** User `contextManagement.compactionTriggerAt`; read per call. */
  readonly getCompactionTriggerAt?: () => number | undefined;
  /** `requestMedia.recoveryDivisor`; read for every compaction. */
  readonly getRecoveryDivisor?: () => number;
  readonly resolveEarlierFiles?: EarlierFilesResolver;
}

/**
 * Structured notice emitted on the compactor's existing logger channel when
 * automatic compaction was triggered but gave up. Content-free: counts,
 * limits, and an attempt total only — never conversation text.
 *
 * Reason mapping (what the code actually distinguishes):
 * - `attempts-exhausted`: every checkpoint candidate overflowed the Provider
 *   input/output budget (`COMPACTION_INPUT_TOO_LARGE`), including when the
 *   smallest candidate never fit locally (`attempts` is then 0).
 * - `insufficient-savings`: a tool-result candidate was planned but not
 *   admitted (no reduction, does not fit, or below minimum savings), and no
 *   checkpoint could run.
 * - `provider-failed`: the checkpoint Provider failed (`CHECKPOINT_PROVIDER_FAILED`),
 *   the generated checkpoint failed final admission (`POST_ADMISSION_FAILED`),
 *   or any other non-abort error escaped the policy.
 * - `policy`: trigger matched but no candidate and no checkpoint were
 *   possible (e.g. tool-result materialization failed best-effort).
 */
export type CompactionGaveUpReason = 'attempts-exhausted' | 'insufficient-savings' | 'provider-failed' | 'policy';

export interface CompactionGaveUpNotice {
  readonly kind: 'compaction-gave-up';
  readonly reason: CompactionGaveUpReason;
  readonly attempts: number;
  /** Share of the model context window the triggering footprint occupied. */
  readonly contextWasPercent?: number;
  readonly timestamp: number;
}

export class AutomaticContextCompactor implements AutomaticContextCompactorPort {
  private readonly toolResultArchiver?: ToolResultArchiver;
  private readonly promptSnapshots?: PromptSnapshotSource;
  private readonly getCompactionTriggerAt?: () => number | undefined;
  private readonly getRecoveryDivisor?: () => number;
  private readonly resolveEarlierFiles?: EarlierFilesResolver;
  /**
   * Footprint keys for which a give-up notice already fired. The hook can
   * re-enter within one turn with an unchanged (still over-limit) history —
   * e.g. a failed recovery followed by the next iteration — and each such
   * re-entry must not repeat the line to the user.
   */
  private readonly gaveUpNotices = new Set<string>();

  constructor(
    private readonly usageAnchor: ContextUsageAnchorState | undefined,
    private readonly checkpointState: SubagentCheckpointStateSource | undefined,
    private readonly logger: Pick<PiTurnRunnerLogger, 'info' | 'error'> | undefined,
    dependencies: AutomaticContextCompactorDependencies,
  ) {
    this.toolResultArchiver = dependencies.toolResultArchiver;
    this.promptSnapshots = dependencies.promptSnapshots;
    this.getCompactionTriggerAt = dependencies.getCompactionTriggerAt;
    this.getRecoveryDivisor = dependencies.getRecoveryDivisor;
    this.resolveEarlierFiles = dependencies.resolveEarlierFiles;
  }

  probeBeforeLlm(input: AutomaticContextCompactionInput): AutomaticContextCompactionProbe {
    input.signal?.throwIfAborted();
    return {
      shouldStart: prepareAutomaticCompaction(
        input,
        this.usageAnchor,
        this.toolResultArchiver,
        this.readCompactionTriggerAt(),
        this.getRecoveryDivisor?.(),
      ).shouldStart,
    };
  }

  async compactBeforeLlm(
    input: AutomaticContextCompactionInput,
    hooks?: ContextCompactionHooks,
  ): Promise<ContextCompactionResult> {
    input.signal?.throwIfAborted();
    const preparation = prepareAutomaticCompaction(
      input,
      this.usageAnchor,
      this.toolResultArchiver,
      this.readCompactionTriggerAt(),
      this.getRecoveryDivisor?.(),
    );
    if (!preparation.shouldStart) {
      return { status: 'unchanged', reason: 'nothing-to-compact' };
    }
    await hooks?.onStarted();
    input.signal?.throwIfAborted();
    const toolResultCompactionCandidate = await materializeToolResultCompactionBestEffort(
      this.toolResultArchiver,
      input,
      preparation,
    );
    input.signal?.throwIfAborted();
    if (!toolResultCompactionCandidate && !preparation.normalTriggerMatched) {
      // The probe matched (tool-result plan) but materialization gave up
      // best-effort and no normal trigger backs it: silent before this notice.
      this.notifyCompactionGaveUp(input, preparation, {
        reason: preparation.toolResultCompactionPlan
          ? 'insufficient-savings'
          : 'nothing-to-compact',
        attempts: 0,
      });
      return { status: 'unchanged', reason: 'nothing-to-compact' };
    }
    // Count checkpoint attempts through the existing hook so the notice can
    // report how many Provider requests were spent giving up.
    let checkpointAttempts = 0;
    const countingHooks: ContextCompactionHooks | undefined = hooks
      ? {
          ...hooks,
          onCheckpointAttemptSettled: (metadata) => {
            checkpointAttempts = Math.max(checkpointAttempts, metadata.attemptNumber);
            hooks.onCheckpointAttemptSettled?.(metadata);
          },
        }
      : {
          onStarted: async () => undefined,
          onCheckpointAttemptSettled: (metadata) => {
            checkpointAttempts = Math.max(checkpointAttempts, metadata.attemptNumber);
          },
        };
    let decision: CompactContextDecision;
    try {
      decision = await runAutomaticPolicy({
        input,
        hooks: countingHooks,
        preparation,
        toolResultCompactionCandidate,
        checkpointState: this.checkpointState,
        logger: this.logger,
        archiver: this.toolResultArchiver,
        promptSnapshots: this.promptSnapshots,
        resolveEarlierFiles: this.resolveEarlierFiles,
      });
    } catch (error) {
      this.notifyCompactionGaveUp(input, preparation, {
        reason: compactionGaveUpReason(error),
        attempts: checkpointAttempts,
      });
      throw error;
    }
    this.usageAnchor?.invalidate(input.sessionId);
    return completedAutomaticCompaction(input, decision);
  }

  /**
   * Emits the structured give-up notice on the existing logger channel,
   * exactly once per triggering footprint. Aborts are user/turn actions, not
   * give-ups, and never surface a line.
   */
  private notifyCompactionGaveUp(
    input: AutomaticContextCompactionInput,
    preparation: ReturnType<typeof prepareAutomaticCompaction>,
    notice: {
      readonly reason: CompactionGaveUpReason | 'nothing-to-compact';
      readonly attempts: number;
    },
  ): void {
    if (notice.reason === 'nothing-to-compact') return;
    if (input.signal?.aborted) return;
    const key = [
      input.sessionId,
      preparation.footprint.inputTokens,
      preparation.footprint.serializedBytes,
      input.messages.length,
    ].join(':');
    if (this.gaveUpNotices.has(key)) return;
    this.gaveUpNotices.add(key);
    const contextWasPercent = compactionContextPercent(
      input,
      preparation.footprint.inputTokens,
    );
    const payload: CompactionGaveUpNotice & { readonly event: 'context_compaction_gave_up' } = {
      event: 'context_compaction_gave_up',
      kind: 'compaction-gave-up',
      reason: notice.reason,
      attempts: notice.attempts,
      ...(contextWasPercent === undefined ? {} : { contextWasPercent }),
      timestamp: Date.now(),
    };
    try {
      if (this.logger?.info) {
        this.logger.info(payload, '[local-runtime-v2] automatic context compaction gave up');
      } else {
        this.logger?.error?.(payload, '[local-runtime-v2] automatic context compaction gave up');
      }
    } catch {
      // Diagnostics are best effort and cannot change compaction.
    }
  }

  /** A failing config read degrades to the built-in trigger. */
  private readCompactionTriggerAt(): number | undefined {
    try {
      return this.getCompactionTriggerAt?.();
    } catch {
      return undefined;
    }
  }
}

/**
 * A repeated request after a provider rejection always compacts, whatever the
 * measured footprint: the rejection proves the request is over a limit the
 * host could not measure, and it is the only compaction that moves images out
 * of history (all of them, user attachments and tool results alike, leaving a
 * line naming each file). Trigger-based compaction leaves images in place.
 * After the images and older tool outputs leave, the recovery always ends in
 * an LLM checkpoint, so a rejected request is never repeated on a history that
 * merely fits the local estimate.
 * Prefix-cached models have no request-byte trigger: their requests keep every
 * image, so a byte estimate would rewrite the prefix before any rejection; an
 * oversized request is rejected and recovered instead. Past the token trigger
 * they checkpoint directly instead of archiving tool outputs first, so the
 * prefix is rewritten once by the summary.
 */
function prepareAutomaticCompaction(
  input: AutomaticContextCompactionInput,
  usageAnchor: ContextUsageAnchorState | undefined,
  archiver: ToolResultArchiver | undefined,
  compactionTriggerAt: number | undefined,
  recoveryDivisor: number | undefined,
) {
  const measurer = createAutomaticFootprintMeasurer(input, usageAnchor);
  const footprint = measurer.measure(input.messages);
  const { providerInputLimit, automaticTriggerAt } = resolveCompactionTokenBudget({
    contextWindow: input.model.contextWindow,
    configuredMaxOutputTokens: input.maxTokens ?? input.model.maxTokens,
    compactionTriggerAt,
  });
  const toolResultCompactionPlan = archiver?.plan({
    sessionId: input.sessionId,
    messages: input.messages,
  });
  const recovering = input.recovery !== undefined;
  const prefixCached = keepsRequestImages(input.model);
  const tokenTriggerMatched = footprint.inputTokens > automaticTriggerAt;
  const normalTriggerMatched =
    recovering ||
    tokenTriggerMatched ||
    (!prefixCached && serializedBytesExceed(input, footprint.serializedBytes));
  return {
    measurer,
    footprint,
    toolResultCompactionPlan,
    archivesImages:
      archiver !== undefined && recovering && listRequestImages(input.messages).length > 0,
    checkpointRequired: recovering || (tokenTriggerMatched && prefixCached),
    canReadArchivedToolResults: hasReadTool(input.tools),
    normalTriggerMatched,
    shouldStart: toolResultCompactionPlan !== undefined || normalTriggerMatched,
    providerInputLimit,
  };
}

function serializedBytesExceed(
  input: AutomaticContextCompactionInput,
  serializedBytes: number,
): boolean {
  return (
    input.maxSerializedInputBytes !== undefined && serializedBytes > input.maxSerializedInputBytes
  );
}

async function runAutomaticPolicy(options: {
  readonly input: AutomaticContextCompactionInput;
  readonly hooks?: ContextCompactionHooks;
  readonly preparation: ReturnType<typeof prepareAutomaticCompaction>;
  readonly toolResultCompactionCandidate: ToolResultCompactionCandidate | undefined;
  readonly checkpointState?: SubagentCheckpointStateSource;
  readonly logger?: Pick<PiTurnRunnerLogger, 'error'>;
  readonly archiver: ToolResultArchiver | undefined;
  readonly promptSnapshots?: PromptSnapshotSource;
  readonly resolveEarlierFiles?: EarlierFilesResolver;
}) {
  const { input, hooks, preparation, archiver, resolveEarlierFiles } = options;
  return compactContext({
    history: input.messages,
    ...(resolveEarlierFiles
      ? { resolveEarlierFiles: () => resolveEarlierFiles(input.sessionId) }
      : {}),
    limits: automaticLimits(input, preparation.providerInputLimit),
    measurePair: async (pair) => preparation.measurer.measurePair(pair),
    ...(options.toolResultCompactionCandidate
      ? { toolResultCompactionCandidate: options.toolResultCompactionCandidate }
      : {}),
    allowLegacyToolTrim: archiver === undefined,
    checkpointRequired: preparation.checkpointRequired,
    ...(archiver
      ? {
          writeImageFile: (messages, image) =>
            archiver.writeImageFile({ sessionId: input.sessionId, messages }, image),
        }
      : {}),
    checkpoint: automaticCheckpoint({
      input,
      hooks,
      tokensBefore: preparation.footprint.inputTokens,
      providerInputLimit: preparation.providerInputLimit,
      promptSnapshots: options.promptSnapshots,
    }),
    ...automaticSubagentCapture(input.sessionId, options.checkpointState, options.logger),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
}

function automaticLimits(
  input: AutomaticContextCompactionInput,
  providerInputLimit: number,
): CompactContextInput['limits'] {
  return {
    providerInputLimit,
    ...(input.maxSerializedInputBytes === undefined
      ? {}
      : { maxSerializedInputBytes: input.maxSerializedInputBytes }),
  };
}

function automaticCheckpoint({
  input,
  hooks,
  tokensBefore,
  providerInputLimit,
  promptSnapshots,
}: {
  readonly input: AutomaticContextCompactionInput;
  readonly hooks: ContextCompactionHooks | undefined;
  readonly tokensBefore: number;
  readonly providerInputLimit: number;
  readonly promptSnapshots: PromptSnapshotSource | undefined;
}): CompactContextInput['checkpoint'] {
  return {
    tokensBefore,
    timestamp: Date.now(),
    ...(hooks?.onCheckpointAttemptSettled
      ? { onAttemptSettled: hooks.onCheckpointAttemptSettled }
      : {}),
    ...(hooks?.getProviderTokenUsage ? { getTokenUsage: hooks.getProviderTokenUsage } : {}),
    open: () => openAutomaticCheckpoint(input, hooks, providerInputLimit, promptSnapshots),
  };
}

async function openAutomaticCheckpoint(
  input: AutomaticContextCompactionInput,
  hooks: ContextCompactionHooks | undefined,
  providerInputLimit: number,
  promptSnapshots: PromptSnapshotSource | undefined,
): Promise<CheckpointSession> {
  if (!input.streamFn) {
    throw new TypeError('Automatic context compaction requires streamFn.');
  }
  const session = await createCheckpointSession({
    model: input.model,
    streamFn: input.streamFn,
    thinkingLevel: input.thinkingLevel,
    providerInputLimit,
    maxOutputTokens: checkpointMaxOutputTokens(
      DEFAULT_COMPACTION_SETTINGS.reserveTokens,
      input.maxTokens ?? input.model.maxTokens,
      input.model.contextWindow,
    ),
    ...(input.maxSerializedInputBytes === undefined
      ? {}
      : { maxSerializedInputBytes: input.maxSerializedInputBytes }),
    ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
    ...(input.headers === undefined ? {} : { headers: input.headers }),
    ...(input.payloadTransform === undefined ? {} : { payloadTransform: input.payloadTransform }),
    ...(hooks?.onProviderRequestSettled
      ? { onRequestSettled: hooks.onProviderRequestSettled }
      : {}),
    ...checkpointGenerationObservers(hooks),
    ...(promptSnapshots ? { promptSnapshots } : {}),
    ...sharedPrefixOption(input),
  });
  const measure = session.measure;
  return {
    ...session,
    fits: (request) =>
      session.fits({
        ...request,
        messages: projectAutomaticContextRequestMessages(request.messages),
      }),
    ...(measure === undefined
      ? {}
      : {
          measure: (request: Parameters<NonNullable<CheckpointSession['measure']>>[0]) =>
            measure({
              ...request,
              messages: projectAutomaticContextRequestMessages(request.messages),
            }),
        }),
    generate: async (request) =>
      await session.generate({
        ...request,
        messages: projectAutomaticContextRequestMessages(request.messages),
      }),
  };
}

function sharedPrefixOption(input: AutomaticContextCompactionInput) {
  const sharedPrefix = resolveCheckpointSharedPrefix(input);
  return sharedPrefix ? { sharedPrefix } : {};
}

function automaticSubagentCapture(
  sessionId: string,
  checkpointState: SubagentCheckpointStateSource | undefined,
  logger: Pick<PiTurnRunnerLogger, 'error'> | undefined,
): Pick<CompactContextInput, 'captureSubagents' | 'onSubagentCaptureFailure'> {
  if (!checkpointState) return {};
  return {
    captureSubagents: () => checkpointState.captureSubagents({ sessionId }),
    onSubagentCaptureFailure: () =>
      logger?.error?.(
        {
          event: 'context_compaction_subagent_checkpoint_capture_failed',
          session_id: sessionId,
        },
        '[local-runtime-v2] subagent checkpoint state capture failed',
      ),
  };
}

function completedAutomaticCompaction(
  input: AutomaticContextCompactionInput,
  decision: CompactContextDecision,
): ContextCompactionResult {
  const { messages } = input;
  // tool_archive and tool_trim keep the earlier assistant turns but rewrite
  // messages between them, so their thinking signatures no longer match the
  // prefix. llm_checkpoint replaces the history with a summary and keeps no turn.
  const replacementMessages =
    decision.method !== 'llm_checkpoint' && keepsRequestImages(input.model)
      ? withoutThinking(decision.replacementMessages)
      : [...decision.replacementMessages];
  const completed = {
    status: 'completed' as const,
    compactionId: `ctx_${randomUUID()}`,
    strategyVersion: 'local-context-compaction-v3',
    method: decision.method,
    replacementMessages,
    messagesBefore: messages.length,
    messagesAfter: replacementMessages.length,
    tokensBefore: decision.measurement.before.inputTokens,
    tokensAfter: decision.measurement.after.inputTokens,
    serializedBytesBefore: decision.measurement.before.serializedBytes,
    serializedBytesAfter: decision.measurement.after.serializedBytes,
    ...hmidRecoveryMetadata(decision),
    ...(decision.method === 'llm_checkpoint' && decision.tokenUsage !== undefined
      ? { tokenUsage: decision.tokenUsage }
      : {}),
  };
  return decision.method === 'llm_checkpoint'
    ? { ...completed, method: decision.method, summary: decision.summary }
    : {
        ...completed,
        method: decision.method,
        replacementSourceIndexes: messages.map((_message, index) => index),
      };
}

function hmidRecoveryMetadata(decision: CompactContextDecision): {
  readonly hmidOverflowRecovered?: true;
} {
  return decision.method === 'llm_checkpoint' && decision.hmidOverflowRecovered
    ? { hmidOverflowRecovered: true }
    : {};
}
function compactionGaveUpReason(error: unknown): CompactionGaveUpReason {
  if (error !== null && typeof error === 'object') {
    try {
      const code = Reflect.get(error, 'code');
      if (code === 'COMPACTION_INPUT_TOO_LARGE') return 'attempts-exhausted';
      if (code === 'CHECKPOINT_PROVIDER_FAILED' || code === 'POST_ADMISSION_FAILED') {
        return 'provider-failed';
      }
    } catch {
      // Fall through to the generic provider-failed mapping.
    }
  }
  return 'provider-failed';
}

function compactionContextPercent(
  input: AutomaticContextCompactionInput,
  inputTokens: number,
): number | undefined {
  const { contextWindow } = input.model;
  if (!(contextWindow > 0) || !(inputTokens >= 0)) return undefined;
  return Math.round((inputTokens / contextWindow) * 100);
}

function hasReadTool(tools: AutomaticContextCompactionInput['tools']): boolean {
  return tools?.some((tool) => tool.name === 'read') === true;
}

async function materializeToolResultCompactionBestEffort(
  archiver: ToolResultArchiver | undefined,
  input: AutomaticContextCompactionInput,
  preparation: ReturnType<typeof prepareAutomaticCompaction>,
): Promise<ToolResultCompactionCandidate | undefined> {
  if (!archiver) return undefined;
  const { sessionId } = input;
  const plan = preparation.toolResultCompactionPlan;
  try {
    let text: ToolResultCompactionCandidate | undefined;
    if (plan) {
      text = preparation.canReadArchivedToolResults
        ? await archiver.materialize({ sessionId, plan })
        : await archiver.materializeTrim({ sessionId, plan });
    }
    const images = preparation.archivesImages
      ? await archiver.archiveImages({ sessionId, messages: text?.messages ?? input.messages })
      : undefined;
    return images ? withArchivedImages(text, images) : text;
  } catch {
    return undefined;
  }
}

function withArchivedImages(
  text: ToolResultCompactionCandidate | undefined,
  images: ToolResultImageArchive,
): ToolResultCompactionCandidate {
  const actualSavingsBytes = (text?.actualSavingsBytes ?? 0) + images.savedBytes;
  if (text && 'trimmedResultCount' in text) {
    return {
      messages: images.messages,
      trimmedResultCount: text.trimmedResultCount + images.archivedImageCount,
      actualSavingsBytes,
    };
  }
  return {
    messages: images.messages,
    archivedResultCount: (text?.archivedResultCount ?? 0) + images.archivedImageCount,
    actualSavingsBytes,
  };
}

/**
 * Request-only image limit for every image, user or tool, on models that do
 * not cache by prefix. Runs after compaction, so its placeholders never reach
 * durable history. A repeated request needs nothing more: compaction has
 * already moved every image out of history. Prefix-cached models skip it, so
 * their requests stay byte-identical until a compaction replaces the history.
 * The projection itself is `projectRequestMedia`, shared with the shared-prefix
 * checkpoint request.
 */
export function createRequestMediaGuardHook(): PiBeforeLlmCallHook {
  return (input) => {
    const { messages, omittedCount } = projectRequestMedia(input);
    return omittedCount === 0
      ? { type: 'continue' }
      : { type: 'replaceRequestMessages', messages, reason: 'request-media-guard' };
  };
}

export function createAutomaticContextRequestFilterHook(): PiBeforeLlmCallHook {
  return (input) => {
    const messages = projectAutomaticContextRequestMessages(input.messages);
    return messages === input.messages
      ? { type: 'continue' }
      : {
          type: 'replaceRequestMessages',
          messages: [...messages],
          reason: 'internal-context-filter',
        };
  };
}

function projectAutomaticContextRequestMessages(messages: readonly AgentMessage[]) {
  return messages;
}

export function createAutomaticFootprintMeasurer(
  input: AutomaticContextCompactionInput,
  usageAnchor: ContextUsageAnchorState | undefined,
) {
  return createLocalContextFootprintMeasurer({
    model: input.model,
    ...(input.systemPrompt === undefined ? {} : { systemPrompt: input.systemPrompt }),
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    ...(usageAnchor
      ? {
          usageAnchor: usageAnchor.bind({
            scope: input.sessionId,
            provider: input.model.provider,
            api: input.model.api,
            model: input.model.id,
            ...(input.systemPrompt === undefined ? {} : { systemPrompt: input.systemPrompt }),
            ...(input.tools === undefined ? {} : { tools: input.tools }),
          }),
        }
      : {}),
  });
}
