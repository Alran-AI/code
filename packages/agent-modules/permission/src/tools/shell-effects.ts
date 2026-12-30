/**
 * What a shell command does to the project, as far as its text tells.
 *
 * This is for advice, never for permission: it guesses, and it errs on the side of saying nothing.
 * It answers two questions, in the order of the commands: which files were changed, and was a
 * program run that could have shown a mistake.
 *
 * Its limits: any program that is not known to be harmless counts as `runs`, whether or not it has
 * anything to do with the change. A program that changes files on its own (a generator, a script in
 * the project) is not recognized as a change. Variables and patterns in file names stay as written.
 */
import { findHeredocBodies, splitShellSourceSegments } from './bash-split.js';
import { isDiscardSinkTarget } from './bash-write-target.js';
import { isKnownSafeCommand } from './safe-command.js';
import { shellTokenizeWithMetadata, type ShellToken } from './shell-tokenize.js';

export type ShellEffect =
  /** Files were changed; none named means that the command does not tell which. */
  | { readonly kind: 'changes'; readonly files: readonly string[] }
  /** The whole content of these files went into the output. */
  | { readonly kind: 'shows'; readonly files: readonly string[] }
  /** These files now contain what the command put there, and nothing else. */
  | { readonly kind: 'creates'; readonly files: readonly string[] }
  /** A program ran that could have shown a mistake. */
  | { readonly kind: 'runs' };

const MAX_NESTING = 2;
/** Stands for a heredoc that was taken out; to the shell it reads like any other input. */
const HEREDOC = '<heredoc';

/** Words in front of a command that do not change what it is. */
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', '(']);
const WRAPPERS = new Set(['sudo', 'env', 'nice', 'nohup', 'time', 'command', 'exec', 'xargs']);
const WRAPPERS_WITH_VALUE = new Set(['timeout']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);

/** Neither change the project nor check it. */
const HARMLESS = new Set(
  (
    'for done fi esac case function cd pushd popd pwd ls cat bat head tail less more wc grep egrep fgrep rg ag ' +
    'find fd tree file stat du df sort uniq cut tr awk column nl rev diff cmp comm jq yq xxd od base64 ' +
    'md5sum sha1sum sha256sum basename dirname realpath readlink echo printf true false test [ [[ sleep wait ' +
    'which type whereis whoami id date uname hostname export unset set source . alias history read ' +
    'mkdir touch chmod chown ln kill pkill ps top lsof ss netstat free uptime man clear exit return ' +
    'git gh prettier black gofmt rustfmt isort get-content get-childitem select-string write-output write-host'
  ).split(' '),
);
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'pip', 'pip3', 'uv', 'poetry', 'cargo', 'go', 'gem', 'bundle', 'composer', 'apt', 'apt-get', 'brew']);
const PACKAGE_WORK = new Set(['install', 'i', 'ci', 'add', 'remove', 'uninstall', 'update', 'upgrade', 'sync', 'init', 'fmt', 'get', 'mod', 'view', 'ls', 'list', 'why', 'outdated', 'config', '-v', '--version']);
/** Put another state of the project in place, without saying which files that touches. */
const GIT_REPLACES = new Set(['apply', 'am', 'revert', 'merge', 'rebase', 'cherry-pick', 'pull', 'bisect']);
const GIT_OPTIONS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
const GIT_STASH_LOOKS = new Set(['list', 'show', 'drop', 'clear', 'create', 'store']);

/** A script given in place that writes files. */
const WRITES_IN_SCRIPT =
  /writeFile|appendFile|createWriteStream|renameSync|unlinkSync|write_text|write_bytes|open\([^)]*['"][wax]\+?b?['"]|File\.write|shutil\.(?:move|copy)|os\.(?:rename|remove)/u;

export function describeShellEffects(command: string, nesting = 0): readonly ShellEffect[] {
  const { script, bodies } = withoutHeredocBodies(command);
  const effects: ShellEffect[] = [];
  let cursor = 0;
  for (const segment of splitShellSourceSegments(script)) {
    const found = script.indexOf(segment, cursor);
    const end = found < 0 ? -1 : found + segment.length;
    if (end >= 0) cursor = end;
    const feedsPipe = end < 0 || /^\s*\|(?!\|)/u.test(script.slice(end));
    effects.push(...effectsOfSegment(segment, { feedsPipe, bodies, nesting }));
  }
  return effects;
}

function effectsOfSegment(
  segment: string,
  context: { readonly feedsPipe: boolean; readonly bodies: string; readonly nesting: number },
): readonly ShellEffect[] {
  const { words, written, appended } = separateRedirects(segment);
  const redirects: ShellEffect[] = [
    ...(written.length > 0
      ? [
          { kind: 'changes' as const, files: written },
          { kind: 'creates' as const, files: written },
        ]
      : []),
    ...(appended.length > 0 ? [{ kind: 'changes' as const, files: appended }] : []),
  ];
  const [name, ...args] = commandWords(words);
  if (name === undefined) return redirects;
  const operands = args.filter((word) => !word.startsWith('-'));

  if (SHELLS.has(name) && args.some((word) => /^-\w*c$/u.test(word)) && context.nesting < MAX_NESTING) {
    const inner = args[args.findIndex((word) => /^-\w*c$/u.test(word)) + 1] ?? '';
    return [...describeShellEffects(inner, context.nesting + 1), ...redirects];
  }
  if (name === 'cat' && operands.length > 0 && written.length + appended.length === 0) {
    const whole = !context.feedsPipe && operands.length === args.length;
    return whole ? [{ kind: 'shows', files: operands }] : [];
  }
  const changed = filesChangedBy(name, args, operands);
  if (changed) return [{ kind: 'changes', files: changed }, ...redirects];
  if (isHarmless(name, args)) return redirects;
  // `node -e` and `python - <<EOF` are as good for changing files as for looking at a result.
  if (WRITES_IN_SCRIPT.test(`${segment}\n${segment.includes(HEREDOC) ? context.bodies : ''}`)) {
    return [{ kind: 'changes', files: [] }, ...redirects];
  }
  return [...redirects, { kind: 'runs' }];
}

/** The files a command changes that exists for changing files; undefined for every other one. */
function filesChangedBy(
  name: string,
  args: readonly string[],
  operands: readonly string[],
): readonly string[] | undefined {
  switch (name) {
    case 'sed':
    case 'perl': {
      if (!args.some((word) => /^-(?:-in-place|[a-zA-Z]*i)/u.test(word))) {
        return name === 'sed' ? [] : undefined;
      }
      const isScriptOption = (word: string | undefined) => /^-[a-zA-Z]*[ef]$/u.test(word ?? '');
      const rest = args.filter(
        (word, index) => word !== '' && !word.startsWith('-') && !isScriptOption(args[index - 1]),
      );
      return args.some(isScriptOption) ? rest : rest.slice(1);
    }
    case 'tee':
    case 'rm':
    case 'mv':
    case 'truncate':
      return operands;
    case 'cp':
    case 'install':
    case 'rsync':
      return operands.slice(-1);
    case 'patch':
      return [];
    case 'set-content':
    case 'add-content':
    case 'out-file':
      return operands.slice(0, 1);
    case 'git':
      return filesChangedByGit(args);
    default:
      return undefined;
  }
}

function filesChangedByGit(all: readonly string[]): readonly string[] | undefined {
  let start = 0;
  while (all[start]?.startsWith('-')) start += GIT_OPTIONS_WITH_VALUE.has(all[start]!) ? 2 : 1;
  const [verb, ...args] = all.slice(start);
  if (verb === undefined) return undefined;
  if (GIT_REPLACES.has(verb)) return [];
  const has = (...options: readonly string[]) => args.some((word) => options.includes(word));
  const operands = args.filter((word) => !word.startsWith('-'));
  const afterDashes = args.includes('--') ? args.slice(args.indexOf('--') + 1) : undefined;
  switch (verb) {
    case 'mv':
    case 'rm':
      return has('--cached') ? undefined : operands;
    case 'restore': {
      if (has('--staged', '-S') && !has('--worktree', '-W')) return undefined;
      return args.filter(
        (word, index) => !word.startsWith('-') && !['-s', '--source'].includes(args[index - 1] ?? ''),
      );
    }
    case 'checkout':
    case 'switch': {
      if (afterDashes) return afterDashes;
      // A new branch from where one stands leaves the files as they are.
      const stays = has('-b', '-B', '-c', '-C', '--create', '--force-create', '--orphan') ? 1 : 0;
      if (args.length === 0 || (stays === 1 && operands.length <= 1)) return undefined;
      return verb === 'checkout' && stays === 0 ? operands.slice(1) : [];
    }
    case 'stash':
      return GIT_STASH_LOOKS.has(operands[0] ?? '') ? undefined : [];
    case 'reset':
      return has('--hard', '--merge', '--keep') ? [] : undefined;
    case 'clean':
      return args.some((word) => /^-[a-zA-Z]*n|^--dry-run$/u.test(word)) ? undefined : [];
    case 'submodule':
      return operands[0] === 'update' ? [] : undefined;
    default:
      return undefined;
  }
}

function isHarmless(name: string, args: readonly string[]): boolean {
  if (name === 'find' && args.some((word) => /^-(?:exec|execdir|delete|ok)$/u.test(word))) return false;
  if (HARMLESS.has(name) || HARMLESS.has(name.toLowerCase())) return true;
  if (PACKAGE_MANAGERS.has(name)) return args[0] === undefined || PACKAGE_WORK.has(args[0]);
  if (args.length === 1 && /^(?:-v|-V|--version|--help|-h)$/u.test(args[0]!)) return true;
  return isKnownSafeCommand([name, ...args]);
}

/** Leaves out keywords, assignments and wrappers in front of the actual command. */
function commandWords(words: readonly string[]): readonly string[] {
  let index = 0;
  let wrapped = false;
  while (index < words.length) {
    const word = words[index]!;
    if (KEYWORDS.has(word) || /^[A-Za-z_]\w*=/u.test(word)) index += 1;
    else if (WRAPPERS.has(word)) {
      wrapped = true;
      index += 1;
    } else if (WRAPPERS_WITH_VALUE.has(word)) {
      index += 1;
      while (words[index]?.startsWith('-')) index += 1;
      index += 1;
    } else if (wrapped && word.startsWith('-')) index += /^-[nPILsdu]$/u.test(word) ? 2 : 1;
    else break;
  }
  const [name, ...args] = words.slice(index);
  if (name === undefined) return [];
  return [name.includes('/') ? (name.split('/').at(-1) ?? name) : name, ...args];
}

function separateRedirects(segment: string): {
  readonly words: readonly string[];
  readonly written: readonly string[];
  readonly appended: readonly string[];
} {
  const words: string[] = [];
  const written: string[] = [];
  const appended: string[] = [];
  const tokens: readonly ShellToken[] = shellTokenizeWithMetadata(segment);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    // Quoted text may contain the same characters, but then the source starts with the quote.
    const source = segment.slice(token.start, token.end);
    if (/^\d*<[<&]?/u.test(source)) {
      if (/^\d*<{1,3}-?$/u.test(source)) index += 1;
      continue;
    }
    const operator = /^(?:\d*|&)(>>|>\|?)/u.exec(source);
    if (!operator) {
      words.push(token.value);
      continue;
    }
    let target = token.value.slice(operator[0].length);
    if (target === '') {
      index += 1;
      target = tokens[index]?.value ?? '';
    }
    if (target === '' || target.startsWith('&') || isDiscardSinkTarget(target)) continue;
    (operator[1] === '>>' ? appended : written).push(target);
  }
  return { words, written, appended };
}

function withoutHeredocBodies(command: string): { readonly script: string; readonly bodies: string } {
  let script = '';
  let bodies = '';
  let cursor = 0;
  for (const { start, end } of findHeredocBodies(command)) {
    script += `${command.slice(cursor, start)}\n`;
    bodies += command.slice(start, end);
    cursor = end;
  }
  script += command.slice(cursor);
  // Without its body the marker would swallow the commands after it.
  if (bodies) script = script.replace(/(?<!<)<<-?\s*(['"]?)[\w.-]+\1/gu, HEREDOC);
  return { script, bodies };
}
