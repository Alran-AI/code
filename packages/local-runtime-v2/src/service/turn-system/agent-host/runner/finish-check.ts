import { extname, isAbsolute, relative, resolve } from 'node:path';
import type {
  PiAfterToolCallHook,
  PiOnStepEndHook,
  PiTurnHooks,
} from '@alran/agent-core/pi-turn-runner';
import type { RuntimeTool } from '@alran/agent-core/tools';
import { fileKnowledgeOf } from '@alran/agent-tools/desktop';
import { describeShellEffects, type ShellEffect } from '@alran/permission';

export const FINISH_CHECK_CUSTOM_TYPE = 'finish_check_reminder';

/**
 * Asks once, before the turn ends, about code that was changed and never tried.
 *
 * Smaller models like to report success after the last edit. A rule in the system prompt does not
 * keep them from it, and nothing fails that could tell them. So when the model wants to finish, and
 * no program ran after its last change to code, it is told so, once per turn. It may still finish:
 * then it has to say that the change is unchecked.
 *
 * What it cannot know (see `describeShellEffects`): whether the program that ran had anything to do
 * with the change, and whether a script in the project changed files on its own. In doubt it stays
 * silent. Looking at files (`ls`, `cat`, `git diff`) is not a check.
 */
export function createFinishCheck(options: {
  readonly sessionId: string;
  readonly workspaceDir: string;
  readonly tools: readonly RuntimeTool[];
}): Required<Pick<PiTurnHooks, 'afterToolCallHook' | 'onStepEndHook'>> | undefined {
  const { sessionId, workspaceDir, tools } = options;
  if (!tools.some(({ def }) => def.name === 'bash')) return undefined;

  /** Code changed since a program last ran. */
  const untried = new Set<string>();
  let asked = false;

  const changed = (files: readonly string[]): void => {
    if (files.length === 0) untried.add('');
    for (const file of files) if (isCode(file, workspaceDir)) untried.add(file);
  };

  const afterToolCall: PiAfterToolCallHook = async ({ toolCall, args, result, isError }) => {
    const input = (args ?? {}) as Record<string, unknown>;
    const details = (result.details ?? {}) as Record<string, unknown>;
    const { name } = toolCall;
    if (name === 'edit' || name === 'write') {
      const file = input.file_path ?? input.path;
      if (!isError && typeof file === 'string') changed([file]);
    } else if (name === 'bash' && typeof input.command === 'string') {
      const effects = describeShellEffects(input.command);
      for (const effect of effects) {
        if (effect.kind === 'changes') changed(effect.files);
        else if (effect.kind === 'runs') untried.clear();
      }
      // A failed or shortened output does not show everything.
      if (!isError && details.is_error !== true) await learn(effects, isShortened(details));
    } else if (!isError && details.is_error !== true && isVerifier(name, input)) {
      untried.clear();
    }
    return undefined;
  };

  /** What a command printed in full, or wrote itself, the model knows as well as after `read`. */
  const learn = async (effects: readonly ShellEffect[], shortened: boolean): Promise<void> => {
    const knowledge = fileKnowledgeOf(sessionId);
    for (const effect of effects) {
      if (effect.kind !== 'creates' && (effect.kind !== 'shows' || shortened)) continue;
      for (const file of effect.files) await knowledge.learnAll(resolve(workspaceDir, file));
    }
  };

  const onStepEnd: PiOnStepEndHook = ({ agent, message, signal, blockedToolCalls }) => {
    // Who was not allowed to run a program does not have to be asked why none ran.
    if (blockedToolCalls && blockedToolCalls.length > 0) untried.clear();
    if (asked || untried.size === 0 || signal.aborted) return;
    if (message.role !== 'assistant' || message.stopReason !== 'stop') return;
    if (message.content.some(({ type }) => type === 'toolCall') || agent.hasQueuedMessages()) return;
    asked = true;
    agent.followUp({
      role: 'custom',
      customType: FINISH_CHECK_CUSTOM_TYPE,
      content: reminder([...untried].filter(Boolean)),
      display: false,
      timestamp: Date.now(),
    });
  };

  return { afterToolCallHook: [afterToolCall], onStepEndHook: [onStepEnd] };
}

function reminder(files: readonly string[]): string {
  const shown = files.slice(0, 3).join(', ');
  const more = files.length > 3 ? ` and ${files.length - 3} more` : '';
  return (
    `<system-reminder>You changed ${files.length > 0 ? `${shown}${more}` : 'code'}, and no program has run since. ` +
    'Before you finish, run the smallest check that could show a mistake: a test, the build, or the program itself. ' +
    'If there is none, or the user does not want one, say that the change is unchecked. ' +
    'Then give your complete final answer; it is the one the user reads.</system-reminder>'
  );
}

const NOT_CODE = new Set(
  '.md .mdx .markdown .txt .rst .adoc .csv .tsv .log .svg .png .jpg .jpeg .gif .webp .pdf'.split(' '),
);

function isCode(file: string, workspaceDir: string): boolean {
  const path = relative(workspaceDir, resolve(workspaceDir, file));
  // Helper scripts and notes outside the project are not what the user asked for.
  if (path.startsWith('..') || isAbsolute(path)) return false;
  return !NOT_CODE.has(extname(path).toLowerCase()) && !/(?:^|[\\/])(?:LICENSE|NOTICE)$/u.test(path);
}

function isShortened(details: Readonly<Record<string, unknown>>): boolean {
  const truncation = details.truncation as { truncated?: unknown } | undefined;
  return truncation?.truncated === true || details.desktop_output_truncation !== undefined;
}

/**
 * Tools that can show a mistake: a look at the result in a browser, somebody else's check, and tools
 * of the user that say in their name that they test or build. Other integrations (an issue tracker,
 * a chat, a search) say nothing about the code, so what is not listed does not count.
 */
function isVerifier(name: string, input: Readonly<Record<string, unknown>>): boolean {
  if (name === 'browser') return true;
  if (name === 'task') return input.agent_name === 'verifier';
  const [prefix, server = '', ...rest] = name.split('__');
  if (prefix !== 'mcp') return false;
  return (
    /(?:^|[-_])(?:playwright|puppeteer|selenium|browser|chrome[-_]?devtools)(?:$|[-_])/iu.test(server) ||
    /^(?:run[-_]?)?(?:all[-_]?)?(?:unit[-_]?)?(?:tests?|build|lint|type[-_]?check|execute[-_]?code|get[-_]?diagnostics)$/iu.test(rest.join('__'))
  );
}
