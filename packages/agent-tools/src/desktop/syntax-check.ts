import { spawn } from 'node:child_process';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { basename, extname } from 'node:path';

/**
 * Says in the result of an edit that the file does not parse any more.
 *
 * A lost bracket is the most common slip of a smaller model. Without this it shows up several steps
 * later, as the failure of something else. The check says nothing while all is well, and nothing
 * about a file that did not parse before either: that one is written in something this check does
 * not know. The change is kept in any case; the next edit may be the one that completes it.
 */
export async function describeBrokenSyntax(change: {
  readonly path: string;
  readonly shownPath: string;
  /** Undefined for a new file. */
  readonly before: string | undefined;
  readonly after: string;
  /** Files this session has broken and not mended yet. Kept up to date here. */
  readonly broken: Set<string>;
}): Promise<string | undefined> {
  const { path, shownPath, before, after, broken } = change;
  const parser = parserFor(path);
  if (!parser || after.length > MAX_CHARS) return undefined;
  const problem = await parser.parse(after);
  if (!problem) {
    broken.delete(path);
    return undefined;
  }
  const wasBroken = broken.has(path);
  if (!wasBroken && before !== undefined && before.trim() !== '' && (await parser.parse(before))) {
    return undefined;
  }
  broken.add(path);
  const state = wasBroken ? 'still does not parse' : before === undefined ? 'does not parse' : 'does not parse any more';
  const line = problem.line === undefined ? undefined : after.split('\n')[problem.line - 1]?.trim();
  return (
    `The change is saved, but ${shownPath} ${state} (checked with ${parser.name}). ` +
    `${problem.line === undefined ? '' : `Line ${problem.line}: `}${problem.message}` +
    `${line ? `\n> ${line.slice(0, MAX_SHOWN_CHARS)}` : ''}\nCorrect this first.`
  );
}

interface Problem {
  readonly line?: number;
  readonly message: string;
}

interface Parser {
  readonly name: string;
  /** Undefined when the source is fine, and also when there is no telling. */
  readonly parse: (source: string) => Promise<Problem | undefined>;
}

const MAX_CHARS = 512 * 1024;
const MAX_SHOWN_CHARS = 160;
const TIMEOUT_MS = 3000;

const PYTHON = [
  'import ast, sys',
  'try: ast.parse(sys.stdin.buffer.read())',
  'except SyntaxError as e: print(f"line {e.lineno}: {e.msg}")',
].join('\n');

const PARSERS: Readonly<Record<string, Parser>> = {
  python: program('python3', ['-I', '-S', '-c', PYTHON], /^line (?<line>\d+): (?<message>.+)$/mu),
  shell: program('bash', ['-n'], /line (?<line>\d+): (?<message>syntax error.+)$/mu),
  php: program('php', ['-n', '-l'], /(?<message>syntax error, .+) in Standard input code on line (?<line>\d+)/u),
  go: program('gofmt', ['-e'], /^<standard input>:(?<line>\d+):\d+: (?<message>.+)$/mu),
  script: { name: 'Node.js', parse: async (source) => parseScript(source) },
  json: { name: 'JSON.parse', parse: async (source) => parseJson(source) },
};

const LANGUAGES: Readonly<Record<string, keyof typeof PARSERS>> = {
  '.js': 'script', '.mjs': 'script', '.cjs': 'script', '.ts': 'script', '.mts': 'script', '.cts': 'script',
  '.json': 'json', '.py': 'python', '.sh': 'shell', '.bash': 'shell', '.php': 'php', '.go': 'go',
};

/** Configuration that is called `.json` and may contain comments. */
const JSON_WITH_COMMENTS = /^(?:tsconfig|jsconfig|devcontainer|\.eslintrc|\.babelrc|settings|launch|tasks|extensions)\b.*\.json$/u;

function parserFor(path: string): Parser | undefined {
  if (JSON_WITH_COMMENTS.test(basename(path))) return undefined;
  const language = LANGUAGES[extname(path).toLowerCase()];
  return language === undefined ? undefined : PARSERS[language];
}

type StripTypes = (source: string, options?: { sourceUrl?: string }) => string;

/** Node.js can read TypeScript itself, and with it all of JavaScript except JSX. */
function parseScript(source: string): Problem | undefined {
  const strip = (nodeModule as { stripTypeScriptTypes?: StripTypes }).stripTypeScriptTypes;
  // JSX and Flow are fine for the project's own tools, but not for this one.
  if (!strip || /<\/[A-Za-z>]|\/>|@flow\b/u.test(source)) return undefined;
  const { emitWarning } = process;
  // Node.js calls the function experimental on stderr, where the terminal interface is drawn.
  process.emitWarning = () => undefined;
  try {
    strip(source, { sourceUrl: SOURCE });
    return undefined;
  } catch (error) {
    const { code, message, stack } = error as NodeJS.ErrnoException;
    if (code !== 'ERR_INVALID_TYPESCRIPT_SYNTAX') return undefined;
    // Allowed at the top of a CommonJS module.
    if (message.startsWith('Return statement is not allowed')) return undefined;
    const line = stack?.startsWith(`${SOURCE}:`) ? Number.parseInt(stack.slice(SOURCE.length + 1), 10) : Number.NaN;
    return { message, ...(Number.isNaN(line) ? {} : { line }) };
  } finally {
    process.emitWarning = emitWarning;
  }
}

const SOURCE = 'source.ts';

function parseJson(source: string): Problem | undefined {
  try {
    JSON.parse(source.replace(/^\uFEFF/u, ''));
    return undefined;
  } catch (error) {
    const message = (error as Error).message.slice(0, MAX_SHOWN_CHARS);
    const line = /\(line (\d+) column \d+\)/u.exec(message)?.[1];
    return { message, ...(line === undefined ? {} : { line: Number(line) }) };
  }
}

/**
 * A program that reads the source from its input and only parses it. When it is not installed, or
 * says something else than expected, the source counts as fine.
 */
function program(command: string, args: readonly string[], problem: RegExp): Parser {
  const parse = async (source: string): Promise<Problem | undefined> => {
    const found = problem.exec(await outputOf(command, args, source))?.groups;
    if (!found?.message) return undefined;
    return { line: Number(found.line), message: found.message.slice(0, MAX_SHOWN_CHARS) };
  };
  return { name: command, parse };
}

function outputOf(command: string, args: readonly string[], input: string): Promise<string> {
  return new Promise((resolve) => {
    let output = '';
    const collect = (chunk: string): void => {
      if (output.length < 64 * 1024) output += chunk;
    };
    const { PATH, SystemRoot } = process.env;
    const child = spawn(command, args, {
      // Not in the project: nothing in there may decide what is run.
      cwd: tmpdir(),
      env: { PATH, SystemRoot, LC_ALL: 'C', PYTHONIOENCODING: 'utf-8' },
      stdio: 'pipe',
      timeout: TIMEOUT_MS,
      windowsHide: true,
    });
    child.on('error', () => resolve(''));
    child.on('close', () => resolve(output));
    child.stdout.setEncoding('utf8').on('data', collect);
    child.stderr.setEncoding('utf8').on('data', collect);
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}
