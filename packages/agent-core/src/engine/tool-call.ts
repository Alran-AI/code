import type {
  AfterToolCallContext,
  AfterToolCallResult,
  AgentContext,
  AgentEvent,
  AgentTool,
  AgentToolCall,
  AgentToolResult,
  BeforeToolCallContext,
  BeforeToolCallResult,
} from '@earendil-works/pi-agent-core';
import {
  validateToolArguments,
  type AssistantMessage,
  type ToolResultMessage,
} from '@earendil-works/pi-ai';
import {
  alignArgumentNames,
  explainMissingTool,
  explainRejectedArguments,
  INCOMPLETE_ARGUMENTS,
  repairArguments,
} from './argument-help.js';

/** One tool call from admission to its final result. Nothing here knows about batches or history. */

export type EngineEventSink = (event: AgentEvent) => Promise<void> | void;

export type ToolCallFailureKind =
  | 'tool_not_found'
  | 'argument_preparation'
  | 'argument_validation'
  | 'before_hook'
  | 'blocked'
  | 'cancelled'
  | 'execution'
  | 'after_hook';

/** Failure classification owned by the engine; hosts must not infer it from text. */
export interface ToolCallFailure {
  kind: ToolCallFailureKind;
  message: string;
  blockedBy?: string;
  approvalStatus?: 'denied' | 'expired';
}

export interface ToolCallHooks {
  beforeToolCall?: (
    context: BeforeToolCallContext,
    signal?: AbortSignal,
  ) => Promise<BeforeToolCallResult | undefined>;
  onToolExecutionStart?: (context: BeforeToolCallContext) => void;
  afterToolCall?: (
    context: AfterToolCallContext,
    signal?: AbortSignal,
  ) => Promise<AfterToolCallResult | undefined>;
  missingToolMessage?: (toolName: string) => string | undefined;
}

/** Relationship of a call that runs inside another one. Only the host can state it. */
export interface ToolCallParent {
  parentToolCallId?: string;
  parentDescription?: string;
}

export interface ToolCallScope {
  readonly context: AgentContext;
  readonly assistantMessage: AssistantMessage;
  readonly hooks: ToolCallHooks;
  readonly signal: AbortSignal | undefined;
  readonly emit: EngineEventSink;
  readonly parent?: ToolCallParent;
  /** Calls whose written arguments break off. They are refused, whatever could be made of them. */
  readonly incomplete?: ReadonlySet<string>;
}

export interface FinishedToolCall {
  toolCall: AgentToolCall;
  result: AgentToolResult<any>;
  isError: boolean;
  args?: unknown;
  failure?: ToolCallFailure;
  isErrorOrigin?: 'tool' | 'hook';
  terminateAgent?: boolean;
}

export interface AdmittedToolCall {
  readonly toolCall: AgentToolCall;
  readonly tool: AgentTool<any>;
  readonly args: unknown;
}

export type ToolCallAdmission =
  | { readonly admitted: AdmittedToolCall }
  | { readonly finished: FinishedToolCall };

const ABORTED = 'Operation aborted';

export function errorResult(message: string): AgentToolResult<any> {
  return { content: [{ type: 'text', text: message }], details: {} };
}

export function announceToolCall(scope: ToolCallScope, toolCall: AgentToolCall): Promise<void> {
  return deliver(scope, {
    type: 'tool_execution_start',
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    args: toolCall.arguments,
    ...parentId(scope),
  });
}

/** Finds the tool, checks the arguments and asks the hooks. Runs nothing. */
export async function admitToolCall(
  scope: ToolCallScope,
  toolCall: AgentToolCall,
): Promise<ToolCallAdmission> {
  const refuse = (failure: ToolCallFailure, args?: unknown, terminateAgent?: boolean) => ({
    finished: {
      toolCall,
      result: errorResult(failure.message),
      isError: true,
      failure,
      ...(args === undefined ? {} : { args }),
      ...(terminateAgent === undefined ? {} : { terminateAgent }),
    },
  });

  const tool = scope.context.tools?.find((candidate) => candidate.name === toolCall.name);
  if (!tool) {
    const message =
      scope.hooks.missingToolMessage?.(toolCall.name) ??
      explainMissingTool(toolCall.name, scope.context.tools ?? []);
    return refuse({ kind: 'tool_not_found', message });
  }
  if (scope.incomplete?.has(toolCall.id)) {
    return refuse({ kind: 'argument_validation', message: INCOMPLETE_ARGUMENTS });
  }

  let prepared = toolCall;
  try {
    const named = alignArgumentNames(tool, toolCall.arguments);
    prepared = { ...toolCall, arguments: (tool.prepareArguments?.(named) ?? named) as never };
  } catch (error) {
    return refuse({ kind: 'argument_preparation', message: messageOf(error) });
  }

  let args: unknown;
  try {
    args = validateToolArguments(tool, prepared);
  } catch (error) {
    args = repairArguments(tool, prepared.arguments);
    if (args === undefined) {
      const message = explainRejectedArguments(tool, messageOf(error));
      return refuse({ kind: 'argument_validation', message });
    }
  }

  const before = scope.hooks.beforeToolCall;
  if (before) {
    let decision: BeforeToolCallResult | undefined;
    try {
      decision = await before(callContext(scope, toolCall, args), scope.signal);
    } catch (error) {
      return refuse({ kind: 'before_hook', message: messageOf(error) }, args);
    }
    if (decision?.block && !scope.signal?.aborted) {
      return refuse(
        {
          kind: 'blocked',
          message: decision.reason || 'Tool execution was blocked',
          ...(decision.blockedBy === undefined ? {} : { blockedBy: decision.blockedBy }),
          ...(decision.approvalStatus === undefined
            ? {}
            : { approvalStatus: decision.approvalStatus }),
        },
        args,
        decision.terminateAgent,
      );
    }
  }
  if (scope.signal?.aborted) return refuse({ kind: 'cancelled', message: ABORTED }, args);
  return { admitted: { toolCall, tool, args } };
}

/** Runs an admitted call and lets the hooks change its result. Never throws for a failing tool. */
export async function runToolCall(
  scope: ToolCallScope,
  { toolCall, tool, args }: AdmittedToolCall,
): Promise<FinishedToolCall> {
  const updates: Promise<void>[] = [];
  let result: AgentToolResult<any>;
  let failure: ToolCallFailure | undefined;
  try {
    scope.hooks.onToolExecutionStart?.(callContext(scope, toolCall, args));
    result = await tool.execute(toolCall.id, args as never, scope.signal, (partialResult) => {
      updates.push(
        deliver(scope, {
          type: 'tool_execution_update',
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          args: toolCall.arguments,
          partialResult,
          ...parentId(scope),
        }),
      );
    });
  } catch (error) {
    failure = { kind: 'execution', message: messageOf(error) };
    result = errorResult(failure.message);
  }
  // A tool may finish before its last progress event was delivered.
  await Promise.all(updates);

  const finished: FinishedToolCall = {
    toolCall,
    args,
    result,
    isError: failure !== undefined,
    ...(failure ? { failure, isErrorOrigin: 'tool' } : {}),
    terminateAgent: false,
  };
  return applyAfterHook(scope, finished);
}

async function applyAfterHook(
  scope: ToolCallScope,
  finished: FinishedToolCall,
): Promise<FinishedToolCall> {
  const after = scope.hooks.afterToolCall;
  if (!after) return finished;
  const { toolCall, args, result, isError } = finished;
  try {
    const patch = await after(
      { ...callContext(scope, toolCall, args), result, isError },
      scope.signal,
    );
    if (!patch) return finished;
    const patched: FinishedToolCall = {
      ...finished,
      result: {
        content: patch.content ?? result.content,
        details: patch.details ?? result.details,
        terminate: patch.terminate ?? result.terminate,
      },
      terminateAgent: patch.terminateAgent === true,
    };
    if (patch.isError === undefined) return patched;
    patched.isError = patch.isError;
    if (patch.isError) patched.isErrorOrigin = patch.isErrorOrigin ?? 'hook';
    else delete patched.isErrorOrigin;
    return patched;
  } catch (error) {
    const failure: ToolCallFailure = { kind: 'after_hook', message: messageOf(error) };
    return { ...finished, result: errorResult(failure.message), isError: true, failure };
  }
}

export function concludeToolCall(scope: ToolCallScope, finished: FinishedToolCall): Promise<void> {
  return deliver(scope, {
    type: 'tool_execution_end',
    toolCallId: finished.toolCall.id,
    toolName: finished.toolCall.name,
    result: finished.result,
    isError: finished.isError,
    ...parentId(scope),
  });
}

/**
 * The whole life of a single call, with its events but without a message for the history.
 * For calls that a program makes inside another tool.
 */
export async function executeToolCall(
  scope: ToolCallScope,
  toolCall: AgentToolCall,
): Promise<FinishedToolCall> {
  await announceToolCall(scope, toolCall);
  const admission = await admitToolCall(scope, toolCall);
  const finished =
    'finished' in admission ? admission.finished : await runToolCall(scope, admission.admitted);
  await concludeToolCall(scope, finished);
  return finished;
}

export function toolResultMessage({
  toolCall,
  result,
  isError,
}: FinishedToolCall): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    content: result.content,
    details: result.details,
    isError,
    timestamp: Date.now(),
  };
}

function callContext(
  scope: ToolCallScope,
  toolCall: AgentToolCall,
  args: unknown,
): BeforeToolCallContext {
  const { parentToolCallId, parentDescription } = scope.parent ?? {};
  return {
    assistantMessage: scope.assistantMessage,
    toolCall,
    args,
    context: scope.context,
    ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
    ...(parentDescription === undefined ? {} : { parentDescription }),
  };
}

function parentId(scope: ToolCallScope): { parentToolCallId?: string } {
  const id = scope.parent?.parentToolCallId;
  return id === undefined ? {} : { parentToolCallId: id };
}

async function deliver(scope: ToolCallScope, event: AgentEvent): Promise<void> {
  await scope.emit(event);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
