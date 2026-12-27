/**
 * Folds ACP `session/update` notifications into the list the browser shows.
 * Every change is reported as one operation, so a browser can apply the same
 * changes in the same order and end up with the same list.
 */
import type * as acp from '@agentclientprotocol/sdk';

import type { DiffContent, Entry, TextEntry, Todo, ToolEntry, ToolStatus } from '../shared/protocol.js';

export type TranscriptOp =
  | { type: 'entry'; entry: Entry }
  | { type: 'append'; id: string; text: string }
  | { type: 'remove'; id: string };

/** Longer tool output is cut: it is for reading, and the file or log still has all of it. */
const MAX_OUTPUT = 200_000;

export class Transcript {
  readonly entries: Entry[] = [];
  todos: Todo[] = [];
  private readonly byId = new Map<string, number>();
  private readonly byCall = new Map<string, string>();
  private next = 1;
  /** When a live tool call was first seen, to time it where the runtime does not. */
  private readonly began = new Map<string, number>();

  constructor(private readonly clock?: () => number) {}

  /** Set while history is replayed: nothing in it happens now. */
  replaying = false;

  private add(entry: Entry): TranscriptOp {
    this.byId.set(entry.id, this.entries.length);
    this.entries.push(entry);
    return { type: 'entry', entry };
  }

  private put(entry: Entry): TranscriptOp {
    const at = this.byId.get(entry.id);
    if (at === undefined) return this.add(entry);
    this.entries[at] = entry;
    return { type: 'entry', entry };
  }

  private newId(prefix: string): string {
    return `${prefix}${this.next++}`;
  }

  /** What the user typed here. ACP does not echo a live prompt back. */
  user(text: string, images?: TextEntry['images'], at = Date.now()): TranscriptOp {
    return this.add({
      id: this.newId('u'),
      kind: 'user',
      text,
      at,
      ...(images?.length ? { images } : {}),
    });
  }

  notice(text: string, tone: 'info' | 'error' = 'info', at = Date.now()): TranscriptOp {
    return this.add({ id: this.newId('n'), kind: 'notice', tone, text, at });
  }

  private chunk(
    kind: TextEntry['kind'],
    content: acp.ContentBlock,
    messageId: string | undefined,
    at: number | undefined,
  ): TranscriptOp[] {
    let text = '';
    let image: { mimeType: string; data: string } | undefined;
    if (content.type === 'text') text = content.text;
    else if (content.type === 'image') image = { mimeType: content.mimeType, data: content.data };
    else if (content.type === 'resource_link') text = content.title ?? content.name;
    if (kind === 'user') text = asTyped(text);
    if (!text && !image) return [];
    const open = this.openEntry(kind, messageId);
    if (open) {
      if (image) {
        return [this.put({ ...open, images: [...(open.images ?? []), image] })];
      }
      open.text += text;
      return [{ type: 'append', id: open.id, text }];
    }
    return [
      this.add({
        id: this.newId(kind[0]!),
        kind,
        text,
        ...(messageId ? { messageId } : {}),
        ...(image ? { images: [image] } : {}),
        ...(at === undefined ? {} : { at }),
      }),
    ];
  }

  /**
   * The entry a chunk continues. A model can send the end of its reasoning after
   * its answer has begun, so within one message each kind keeps its own entry.
   */
  private openEntry(kind: TextEntry['kind'], messageId: string | undefined): TextEntry | undefined {
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      const entry = this.entries[index]!;
      if (entry.kind !== 'assistant' && entry.kind !== 'thought' && entry.kind !== 'user') return undefined;
      if (entry.kind === kind && entry.messageId === messageId) return entry;
      // Look past the other half of the same answer, and past nothing else.
      if (messageId === undefined || entry.kind === 'user' || entry.messageId !== messageId) return undefined;
    }
    return undefined;
  }

  private tool(update: acp.ToolCall | acp.ToolCallUpdate, at: number | undefined): TranscriptOp[] {
    const callId = update.toolCallId;
    const id = this.byCall.get(callId);
    const before = id === undefined ? undefined : (this.entries[this.byId.get(id)!] as ToolEntry);
    const named = update as { name?: string | null; title?: string | null; kind?: string | null };
    const name = named.name ?? before?.name ?? named.title ?? 'tool';
    const entry: ToolEntry = {
      ...(before ?? {
        id: this.newId('t'),
        kind: 'tool' as const,
        callId,
        status: 'pending' as ToolStatus,
        ...(at === undefined ? {} : { at }),
      }),
      name,
      toolKind: named.kind ?? before?.toolKind ?? 'other',
      status: toolStatus(update.status) ?? before?.status ?? 'pending',
    };
    if (update.rawInput !== undefined && update.rawInput !== null) entry.input = update.rawInput;
    const output = outputText(update);
    if (output !== undefined) entry.output = clip(output);
    const exit = exitCode(update.rawOutput, entry.output);
    if (exit !== undefined) entry.exitCode = exit;
    // A command that ran and returned non-zero failed, whatever the tool says about itself.
    if (entry.exitCode !== undefined && entry.exitCode !== 0 && entry.status === 'completed') {
      entry.status = 'failed';
    }
    const diffs = diffContent(update.content) ?? editDiffs(name, entry.input);
    if (diffs) entry.diffs = diffs;
    const meta = (update._meta?.['alran-code/tool'] ?? undefined) as
      | { durationMs?: number }
      | undefined;
    if (meta?.durationMs !== undefined) entry.durationMs = meta.durationMs;
    if (this.clock && !this.replaying) {
      const done = entry.status === 'completed' || entry.status === 'failed';
      const start = this.began.get(callId);
      if (!done && start === undefined) this.began.set(callId, this.clock());
      else if (done && start !== undefined) {
        entry.durationMs ??= Math.max(0, this.clock() - start);
        this.began.delete(callId);
      }
    }
    this.byCall.set(callId, entry.id);
    const todos = todoList(name, entry.input);
    if (todos) this.todos = todos;
    return [this.put(entry)];
  }

  apply(update: acp.SessionUpdate): TranscriptOp[] {
    const stamp = (update._meta?.['alran-code/message'] ?? undefined) as
      | { timestamp?: number }
      | undefined;
    const at = stamp?.timestamp ?? undefined;
    switch (update.sessionUpdate) {
      case 'user_message_chunk':
        return this.chunk('user', update.content, update.messageId ?? undefined, at);
      case 'agent_message_chunk':
        return this.chunk('assistant', update.content, update.messageId ?? undefined, at);
      case 'agent_thought_chunk':
        return this.chunk('thought', update.content, update.messageId ?? undefined, at);
      case 'tool_call':
      case 'tool_call_update':
        return this.tool(update, at);
      case 'plan':
        this.todos = update.entries.map((entry) => ({
          content: entry.content,
          status: entry.status,
        }));
        return [];
      case 'plan_update': {
        const plan = update.plan;
        if (plan.type !== 'markdown') return [];
        return [
          this.put({
            id: `plan-${plan.planId}`,
            kind: 'plan',
            planId: plan.planId,
            markdown: plan.content,
          }),
        ];
      }
      default:
        return [];
    }
  }
}

/**
 * The history holds a message as the model got it. Show it as it was sent: the
 * answer to a question in words, and an attached file by its name.
 */
function asTyped(text: string): string {
  const files = text.replaceAll(/\n*Referenced resource: (.+) \(file:\/\/[^\n]*\)/gu, '\n📎 $1');
  if (!files.startsWith('<questionnaire-response>')) return files;
  const words = files.replace(/^<questionnaire-response>[\s\S]*?<\/questionnaire-response>\s*/u, '');
  return words.trim() || 'Answered a question';
}

function toolStatus(status: string | null | undefined): ToolStatus | undefined {
  if (status === 'in_progress') return 'running';
  if (status === 'pending' || status === 'completed' || status === 'failed') return status;
  return undefined;
}

function clip(text: string): string {
  return text.length <= MAX_OUTPUT
    ? text
    : `${text.slice(0, MAX_OUTPUT)}\n… ${String(text.length - MAX_OUTPUT)} more characters`;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function contentText(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const texts = value.flatMap((block) => {
    const item = record(block);
    return item && typeof item.text === 'string' ? [item.text] : [];
  });
  return texts.length ? texts.join('\n') : undefined;
}

function outputText(update: acp.ToolCall | acp.ToolCallUpdate): string | undefined {
  const raw = update.rawOutput;
  if (typeof raw === 'string') return raw;
  const object = record(raw);
  if (object) {
    const text = contentText(object.content);
    if (text !== undefined) return text;
    if (typeof object.error === 'string') return object.error;
    return JSON.stringify(object, null, 2);
  }
  return undefined;
}

function exitCode(rawOutput: unknown, output: string | undefined): number | undefined {
  const details = record(record(rawOutput)?.details);
  const code = record(details?.execution)?.exitCode ?? record(details?.processOutput)?.exitCode;
  if (typeof code === 'number') return code;
  const said = output && /(?:^|\n)Command exited with code (-?\d+)\s*$/u.exec(output);
  return said ? Number(said[1]) : undefined;
}

function diffContent(content: acp.ToolCallContent[] | null | undefined): DiffContent[] | undefined {
  const diffs = (content ?? []).flatMap((block): DiffContent[] =>
    block.type === 'diff'
      ? [
          {
            path: block.path,
            newText: block.newText,
            ...(block.oldText == null ? {} : { oldText: block.oldText }),
          },
        ]
      : [],
  );
  return diffs.length ? diffs : undefined;
}

/** The edit and write tools say what they change in their input. */
function editDiffs(name: string, input: unknown): DiffContent[] | undefined {
  const args = record(input);
  const path = args?.path ?? args?.file_path ?? args?.filePath;
  if (!args || typeof path !== 'string') return undefined;
  if (name === 'write' && typeof args.content === 'string') return [{ path, newText: args.content }];
  if (name !== 'edit') return undefined;
  const edits = Array.isArray(args.edits) ? args.edits : [args];
  const diffs = edits.flatMap((edit): DiffContent[] => {
    const item = record(edit);
    const oldText = item?.oldText ?? item?.old_string ?? item?.oldString;
    const newText = item?.newText ?? item?.new_string ?? item?.newString;
    return typeof oldText === 'string' && typeof newText === 'string'
      ? [{ path, oldText, newText }]
      : [];
  });
  return diffs.length ? diffs : undefined;
}

function todoList(name: string, input: unknown): Todo[] | undefined {
  if (!/^todo_?write$/iu.test(name)) return undefined;
  const todos = record(input)?.todos;
  if (!Array.isArray(todos)) return undefined;
  return todos.flatMap((value): Todo[] => {
    const item = record(value);
    const content = item?.content ?? item?.title ?? item?.text;
    if (typeof content !== 'string') return [];
    const status = item?.status;
    return [
      {
        content,
        status: status === 'completed' || status === 'in_progress' ? status : 'pending',
      },
    ];
  });
}
