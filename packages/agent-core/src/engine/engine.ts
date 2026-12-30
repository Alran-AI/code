import type {
  AgentContext,
  AgentEvent,
  AgentMessage,
  AgentToolCall,
  ShouldStopAfterTurnContext,
  StreamFn,
  ThinkingLevel,
} from '@earendil-works/pi-agent-core';
import type {
  AssistantMessage,
  Message,
  Model,
  SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { runToolBatch, type EngineTool, type ToolBatchOutcome } from './tool-batch.js';
import { RepeatedResults } from './repeated-results.js';
import { StuckHints } from './stuck-hints.js';
import type { ToolCallHooks } from './tool-call.js';
import { isIncompleteJson, toolMeantBy } from './argument-help.js';
import { ToolOffer, withoutEngineFields, type OnDemandTool } from './tool-offer.js';

/**
 * The agent: a conversation, and the loop that carries it on.
 *
 * One step is one response of the model and the tool calls in it. The engine repeats steps until
 * the model answers without a tool call and nobody has anything to add.
 *
 * There is exactly one copy of the conversation, `state.messages`. A message enters it in one
 * place, when its `message_end` is emitted, and before any listener hears of it. Whoever replaces
 * the conversation between two requests (compaction) replaces what the next request is made of.
 */

export interface AgentEngineOptions {
  systemPrompt: string;
  model: Model<any>;
  thinkingLevel: ThinkingLevel;
  tools: readonly OnDemandTool[];
  messages: readonly AgentMessage[];
  streamFn: StreamFn;
  convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
  getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
  onPayload?: SimpleStreamOptions['onPayload'];
  onResponse?: SimpleStreamOptions['onResponse'];
  sessionId?: string;
  missingToolMessage?: (toolName: string) => string | undefined;
  /** Finds a tool that is not in the catalog for a call the model made anyway. */
  resolveMissingTool?: (toolCall: AgentToolCall) => EngineTool | undefined;
  shouldStopAfterTurn?: (context: ShouldStopAfterTurnContext) => boolean | Promise<boolean>;
  shouldStopAfterSteering?: () => boolean | Promise<boolean>;
  /** Replaces tool calls in a run that must not make any. */
  unexpectedToolCallFallback?: string;
}

export interface AgentEngineState {
  readonly systemPrompt: string;
  readonly model: Model<any>;
  readonly thinkingLevel: ThinkingLevel;
  /** All tools that can run, offered or not. */
  readonly tools: readonly OnDemandTool[];
  messages: AgentMessage[];
  /** Calls that have started and not ended. */
  readonly pendingToolCalls: ReadonlySet<string>;
  /** The error of the last run, if it ended with one. */
  readonly errorMessage?: string;
}

export type AgentEngineListener = (event: AgentEvent, signal: AbortSignal) => Promise<void> | void;

interface ActiveRun {
  readonly controller: AbortController;
  readonly done: Promise<void>;
}

const NO_USAGE: AssistantMessage['usage'] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const NO_TOOLS: ToolBatchOutcome = { messages: [], terminate: false };

export class AgentEngine {
  readonly state: AgentEngineState & { errorMessage?: string };

  beforeToolCall?: ToolCallHooks['beforeToolCall'];
  onToolExecutionStart?: ToolCallHooks['onToolExecutionStart'];
  afterToolCall?: ToolCallHooks['afterToolCall'];
  shouldStopAfterTurn?: AgentEngineOptions['shouldStopAfterTurn'];
  /**
   * Last word on the messages of the next request. May replace `state.messages`; what it returns
   * is sent, and may differ from the conversation.
   */
  prepareRequest?: (messages: AgentMessage[], signal: AbortSignal) => Promise<AgentMessage[]>;

  private readonly options: AgentEngineOptions;
  private readonly offer: ToolOffer;
  private readonly reviewers = { hints: new StuckHints(), repeated: new RepeatedResults() };
  private readonly pendingToolCalls = new Set<string>();
  private readonly listeners = new Set<AgentEngineListener>();
  /** Each entry is taken as a whole at one step boundary. */
  private steering: AgentMessage[][] = [];
  private followUps: AgentMessage[][] = [];
  private active?: ActiveRun;

  constructor(options: AgentEngineOptions) {
    this.options = options;
    this.shouldStopAfterTurn = options.shouldStopAfterTurn;
    this.offer = new ToolOffer(options.tools);
    this.state = {
      systemPrompt: options.systemPrompt,
      model: options.model,
      thinkingLevel: options.thinkingLevel,
      tools: [...options.tools],
      messages: [...options.messages],
      pendingToolCalls: this.pendingToolCalls,
    };
  }

  /** Listeners are awaited one after another, and a run ends only after all have heard of it. */
  subscribe(listener: AgentEngineListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Says something to the model at the next step boundary. */
  steer(message: AgentMessage): void {
    this.steering.push([message]);
  }

  /** The same for messages that belong together. */
  steerBatch(messages: readonly AgentMessage[]): void {
    if (messages.length > 0) this.steering.push([...messages]);
  }

  /** Says something to the model once it would otherwise stop. */
  followUp(message: AgentMessage): void {
    this.followUps.push([message]);
  }

  hasQueuedMessages(): boolean {
    return this.steering.length > 0 || this.followUps.length > 0;
  }

  get signal(): AbortSignal | undefined {
    return this.active?.controller.signal;
  }

  abort(): void {
    this.active?.controller.abort();
  }

  async waitForIdle(): Promise<void> {
    await this.active?.done;
  }

  /** The tools the model sees with the next request. */
  offeredTools(messages: readonly AgentMessage[] = this.state.messages): readonly OnDemandTool[] {
    return this.offer.for(messages);
  }

  async prompt(messages: readonly AgentMessage[]): Promise<void> {
    await this.run([...messages], true);
  }

  /** Goes on from the conversation as it is, or with what was queued after the last answer. */
  async continue(): Promise<void> {
    this.assertIdle();
    const last = this.state.messages.at(-1);
    if (!last) throw new Error('No messages to continue from');
    if (last.role !== 'assistant') {
      await this.run([], true);
      return;
    }
    const steering = this.steering.shift();
    const queued = steering ?? this.followUps.shift();
    if (!queued) throw new Error('Cannot continue from message role: assistant');
    // What was just taken from the queue gets an answer of its own.
    await this.run(queued, steering === undefined);
  }

  private async run(messages: AgentMessage[], takeSteering: boolean): Promise<void> {
    this.assertIdle();
    const controller = new AbortController();
    let finish = (): void => undefined;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.active = { controller, done };
    delete this.state.errorMessage;
    try {
      await this.loop(messages, takeSteering, controller.signal);
    } catch (error) {
      await this.reportFailure(error, controller.signal.aborted);
    } finally {
      this.pendingToolCalls.clear();
      delete this.active;
      finish();
    }
  }

  private async loop(
    prompts: readonly AgentMessage[],
    takeSteering: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const added: AgentMessage[] = [];
    const say = async (messages: readonly AgentMessage[] = []): Promise<void> => {
      for (const message of messages) {
        added.push(message);
        await this.emit({ type: 'message_start', message });
        await this.emit({ type: 'message_end', message });
      }
    };

    await this.emit({ type: 'agent_start' });
    await this.emit({ type: 'turn_start' });
    await say(prompts);
    if (takeSteering) await say(this.steering.shift());

    for (;;) {
      const { message, incomplete } = await this.respond(signal);
      added.push(message);
      const failed = message.stopReason === 'error' || message.stopReason === 'aborted';
      const batch = failed ? NO_TOOLS : await this.runTools(message, incomplete, signal);
      added.push(...batch.messages);
      await this.emit({ type: 'turn_end', message, toolResults: batch.messages });
      if (failed) break;
      const context = this.context();
      const { messages: toolResults } = batch;
      if (await this.shouldStopAfterTurn?.({ message, toolResults, context, newMessages: added })) {
        break;
      }

      const steering = this.steering.shift();
      if ((await this.options.shouldStopAfterSteering?.()) === true) break;
      const goesOn = toolResults.length > 0 && !batch.terminate;
      const next = steering ?? (goesOn ? [] : this.followUps.shift());
      if (!next) break;
      await this.emit({ type: 'turn_start' });
      await say(next);
    }
    await this.emit({ type: 'agent_end', messages: added });
  }

  /** One response of the model. It is part of the conversation when this returns. */
  private async respond(
    signal: AbortSignal,
  ): Promise<{ message: AssistantMessage; incomplete: ReadonlySet<string> }> {
    const { options, state } = this;
    const request = this.prepareRequest
      ? await this.prepareRequest([...state.messages], signal)
      : [...state.messages];
    const llmMessages = await options.convertToLlm(request);
    const apiKey = await options.getApiKey?.(state.model.provider);
    const stream = await options.streamFn(
      state.model,
      {
        systemPrompt: state.systemPrompt,
        messages: llmMessages,
        tools: this.offeredTools().map(withoutEngineFields),
      },
      {
        ...(state.thinkingLevel === 'off' ? {} : { reasoning: state.thinkingLevel }),
        ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
        ...(options.onPayload ? { onPayload: options.onPayload } : {}),
        ...(options.onResponse ? { onResponse: options.onResponse } : {}),
        ...(apiKey ? { apiKey } : {}),
        transport: 'auto',
        signal,
      },
    );

    let started = false;
    /** The arguments of each call as the model wrote them, by position in the response. */
    const written = new Map<number, string>();
    for await (const event of stream) {
      if (event.type === 'done' || event.type === 'error') break;
      if (event.type === 'toolcall_start') written.delete(event.contentIndex);
      if (event.type === 'toolcall_delta') {
        written.set(event.contentIndex, (written.get(event.contentIndex) ?? '') + event.delta);
      }
      if (event.type === 'start') {
        written.clear();
        started = true;
        await this.emit({ type: 'message_start', message: { ...event.partial } });
      } else if (started) {
        await this.emit({
          type: 'message_update',
          assistantMessageEvent: event,
          message: { ...event.partial },
        });
      }
    }
    const result = await stream.result();
    const incomplete = new Set<string>();
    for (const [index, text] of written) {
      const block = result.content[index];
      if (block?.type === 'toolCall' && isIncompleteJson(text)) incomplete.add(block.id);
    }
    const message = this.withKnownToolNames(
      withoutUnexpectedToolCalls(result, options.unexpectedToolCallFallback),
    );
    if (!started) await this.emit({ type: 'message_start', message: { ...message } });
    await this.emit({ type: 'message_end', message });
    return { message, incomplete };
  }

  /**
   * A call under another agent's name for a tool gets its real name before anything sees it:
   * permission rules, the user and the conversation all deal with the tool that runs.
   */
  private withKnownToolNames(message: AssistantMessage): AssistantMessage {
    const names = this.state.tools.map(({ name }) => name);
    let changed = false;
    const content = message.content.map((block) => {
      if (block.type !== 'toolCall' || names.includes(block.name)) return block;
      if (this.options.missingToolMessage?.(block.name) !== undefined) return block;
      const name = toolMeantBy(block.name, names);
      if (name === undefined) return block;
      changed = true;
      return { ...block, name };
    });
    return changed ? { ...message, content } : message;
  }

  private async runTools(
    message: AssistantMessage,
    incomplete: ReadonlySet<string>,
    signal: AbortSignal,
  ): Promise<ToolBatchOutcome> {
    const toolCalls = message.content.filter((block) => block.type === 'toolCall');
    if (toolCalls.length === 0) return NO_TOOLS;
    return runToolBatch(
      {
        context: this.context(this.resolveMissing(toolCalls)),
        assistantMessage: message,
        hooks: {
          beforeToolCall: this.beforeToolCall,
          onToolExecutionStart: this.onToolExecutionStart,
          afterToolCall: this.afterToolCall,
          missingToolMessage: this.options.missingToolMessage,
        },
        signal,
        emit: (event) => this.emit(event),
        incomplete,
      },
      toolCalls,
      this.reviewers,
    );
  }

  private context(extraTools: readonly EngineTool[] = []): AgentContext {
    return {
      systemPrompt: this.state.systemPrompt,
      messages: [...this.state.messages],
      tools: [...this.state.tools, ...extraTools],
    };
  }

  private resolveMissing(toolCalls: readonly AgentToolCall[]): EngineTool[] {
    const resolve = this.options.resolveMissingTool;
    if (!resolve) return [];
    const found = new Map<string, EngineTool>();
    for (const toolCall of toolCalls) {
      if (this.state.tools.some(({ name }) => name === toolCall.name)) continue;
      const tool = resolve(toolCall);
      if (tool?.name === toolCall.name && !found.has(tool.name)) found.set(tool.name, tool);
    }
    return [...found.values()];
  }

  /** The only place where the conversation grows. */
  private async emit(event: AgentEvent): Promise<void> {
    const signal = this.active?.controller.signal;
    if (!signal) throw new Error('Agent event outside of a run');
    if (event.type === 'message_end') this.state.messages.push(event.message);
    if (event.type === 'tool_execution_start') this.pendingToolCalls.add(event.toolCallId);
    if (event.type === 'tool_execution_end') this.pendingToolCalls.delete(event.toolCallId);
    if (event.type === 'turn_end' && event.message.role === 'assistant') {
      const { errorMessage } = event.message;
      if (errorMessage) this.state.errorMessage = errorMessage;
    }
    for (const listener of this.listeners) await listener(event, signal);
  }

  /** A run that broke still ends like every other one: with a message and its events. */
  private async reportFailure(error: unknown, aborted: boolean): Promise<void> {
    const { api, provider, id } = this.state.model;
    const message: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: '' }],
      api,
      provider,
      model: id,
      usage: NO_USAGE,
      stopReason: aborted ? 'aborted' : 'error',
      errorMessage: error instanceof Error ? error.message : String(error),
      timestamp: Date.now(),
    };
    await this.emit({ type: 'message_start', message });
    await this.emit({ type: 'message_end', message });
    await this.emit({ type: 'turn_end', message, toolResults: [] });
    await this.emit({ type: 'agent_end', messages: [message] });
  }

  private assertIdle(): void {
    if (this.active) {
      throw new Error('Agent is already at work. Queue the message, or wait until it is done.');
    }
  }
}

function withoutUnexpectedToolCalls(
  message: AssistantMessage,
  fallbackText: string | undefined,
): AssistantMessage {
  const fallback = fallbackText?.trim();
  if (
    !fallback ||
    message.stopReason === 'error' ||
    message.stopReason === 'aborted' ||
    !message.content.some((block) => block.type === 'toolCall')
  ) {
    return message;
  }
  const content = message.content.filter((block) => block.type !== 'toolCall');
  if (!content.some((block) => block.type === 'text' && block.text.includes(fallback))) {
    const index = content.findLastIndex((block) => block.type === 'text' && block.text.trim());
    const block = content[index];
    if (block?.type === 'text') {
      content[index] = { ...block, text: `${block.text.trimEnd()}\n\n${fallback}` };
    } else {
      content.push({ type: 'text', text: fallback });
    }
  }
  return { ...message, content, stopReason: 'stop' };
}
