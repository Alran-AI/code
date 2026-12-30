import type { RuntimeTool } from '@alran/agent-core/tools';
import { isKnownSafeCommand, isKnownSafePowerShellCommand } from '@alran/permission';

/**
 * Tools that most turns never need, and that need something to have happened first: a goal, a
 * running task, another session, a website to publish. Whatever brings one of them into play also
 * names it, in a reminder, a receipt or the instructions of a skill. That is when the model gets
 * to see it. Until then its definition would only cost tokens and invite calls that lead nowhere.
 */
const ON_DEMAND = new Set([
  'get_goal',
  'link_list',
  'link_send',
  'task_append',
  'task_output',
  'task_query',
  'task_stop',
  'task_wait',
  'update_goal',
  'website_deploy',
]);

/** A group of Agents is worth its definition once the conversation is about Agents at all. */
const DELEGATION = /\b(?:sub-?agents?|agents?|agenten|parallel|delegate|swarm|fan.?out)\b/iu;

/**
 * File contents and command output may contain any word. They come from a project, not from the
 * runtime, so a name in them is no occasion.
 */
const PROJECT_OUTPUT = new Set(['read', 'grep', 'glob', 'web_fetch', 'web_search']);

export function withToolOccasions(tools: readonly RuntimeTool[]): readonly RuntimeTool[] {
  return tools.map((tool) => {
    const { name } = tool.def;
    if (tool.source !== undefined && tool.source !== 'builtin') return tool;
    if (name === 'bash') return { ...tool, readsOnly: isReadOnlyCommand };
    if (name === 'task_spawn') {
      return {
        ...tool,
        offerWhen: (message) =>
          mentions(message, /\btask_spawn\b/u, ['task']) ||
          // The reminder that opens a session calls Alran Code itself an agent.
          mentions(message, DELEGATION, [], withoutReminders),
      };
    }
    if (!ON_DEMAND.has(name)) return tool;
    const pattern = new RegExp(`\\b${name}\\b`, 'u');
    return { ...tool, offerWhen: (message) => mentions(message, pattern, [name]) };
  });
}

type Message = Parameters<NonNullable<RuntimeTool['offerWhen']>>[0];

const REMINDERS = /<system-reminder>[\s\S]*?<\/system-reminder>/gu;
const withoutReminders = (text: string): string => text.replace(REMINDERS, '');

function mentions(
  message: Message,
  pattern: RegExp,
  calls: readonly string[],
  relevant: (text: string) => string = (text) => text,
): boolean {
  if (message.role === 'assistant') {
    return message.content.some((block) => block.type === 'toolCall' && calls.includes(block.name));
  }
  if (message.role === 'toolResult') {
    if (PROJECT_OUTPUT.has(message.toolName)) return false;
    // The runtime adds a receipt to a command only when it goes on in the background.
    if (message.toolName === 'bash' && !hasTaskId(message.details)) return false;
  }
  return pattern.test(relevant(textOf(message)));
}

function textOf(message: Message): string {
  const content: unknown = Reflect.get(message, 'content');
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block: unknown) =>
      typeof block === 'object' && block !== null ? String(Reflect.get(block, 'text') ?? '') : '',
    )
    .join('\n');
}

function hasTaskId(details: unknown): boolean {
  return typeof details === 'object' && details !== null && Boolean(Reflect.get(details, 'task_id'));
}

/** Known to change nothing, so that it may run next to others. In doubt it runs alone. */
function isReadOnlyCommand(args: unknown): boolean {
  if (typeof args !== 'object' || args === null) return false;
  const command: unknown = Reflect.get(args, 'command');
  if (typeof command !== 'string' || Reflect.get(args, 'run_in_background') === true) return false;
  return process.platform === 'win32'
    ? isKnownSafePowerShellCommand(command)
    : isKnownSafeCommand(['bash', '-lc', command]);
}
