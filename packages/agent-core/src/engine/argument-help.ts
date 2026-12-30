import type { AgentTool } from '@earendil-works/pi-agent-core';
import { repairRuntimeToolInput } from '../tools/input-validation.js';

/**
 * What a model has to know to repeat a rejected call correctly: what was wrong, and what the tool
 * takes. The arguments it sent are already in the conversation; sending a whole file back would
 * only cost tokens.
 */
export function explainRejectedArguments(tool: AgentTool, message: string): string {
  const reason = message.split('\n\nReceived arguments:')[0] ?? message;
  const signature = describeParameters(tool.parameters);
  return signature ? `${reason}\n\n${tool.name} takes: ${signature}` : reason;
}

/**
 * The names under which other agents know the same tools. A model that learned one of them calls
 * it here too, and would pay a step to be told the right one.
 */
const OTHER_TOOL_NAMES: Readonly<Record<string, readonly string[]>> = {
  read: ['readfile', 'viewfile', 'openfile', 'cat', 'listdir', 'listdirectory', 'listfiles', 'ls'],
  write: ['writefile', 'createfile', 'writetofile'],
  edit: ['editfile', 'strreplace', 'replaceinfile', 'searchreplace'],
  bash: [
    'shell',
    'runterminalcmd',
    'runcommand',
    'executecommand',
    'executebash',
    'runshellcommand',
    'runbash',
    'bashtool',
    'terminal',
  ],
  grep: ['grepsearch', 'ripgrep', 'searchfiles', 'searchcode'],
  glob: ['findfiles', 'globsearch'],
};

/**
 * The tool that is meant by a name that no tool has: the same name written another way (`Read`,
 * `WebFetch`, `functions.bash`), or the usual name of this tool elsewhere. None if in doubt.
 */
export function toolMeantBy(asked: string, names: readonly string[]): string | undefined {
  const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/gu, '');
  const wanted = plain(asked.replace(/^(?:functions|default_api|tools)[.:]/u, ''));
  if (!wanted) return undefined;
  const [same, ...more] = names.filter((name) => plain(name) === wanted);
  if (same !== undefined) return more.length === 0 ? same : undefined;
  return names.find(
    (name) => Object.hasOwn(OTHER_TOOL_NAMES, name) && OTHER_TOOL_NAMES[name]!.includes(wanted),
  );
}

/** Names that other tools and other agents use for the same thing, so models mix them up. */
const SAME_MEANING = [
  ['path', 'file_path', 'filePath', 'filepath', 'filename', 'file', 'target_file'],
  ['old_string', 'old_str', 'oldString', 'old_text', 'oldText'],
  ['new_string', 'new_str', 'newString', 'new_text', 'newText'],
  ['content', 'contents', 'file_text', 'text'],
  ['command', 'cmd'],
  ['pattern', 'query', 'regex'],
];

/**
 * Puts a value under the name the tool knows, if it is clear which one is meant: a required
 * parameter is missing, and exactly one argument the tool does not know has the same meaning. Such a
 * call would be rejected otherwise, and cost the model another step to say the same again.
 */
export function alignArgumentNames(tool: AgentTool, args: unknown): unknown {
  const known = recordAt(tool.parameters, 'properties');
  const required: unknown = Reflect.get(tool.parameters as object, 'required');
  if (!known || !Array.isArray(required) || !isRecord(args)) return args;
  let aligned = args;
  for (const name of required as string[]) {
    if (Object.hasOwn(args, name)) continue;
    const others = SAME_MEANING.find((group) => group.includes(name)) ?? [];
    const [meant, ...more] = others.filter((key) => Object.hasOwn(args, key) && !(key in known));
    if (meant === undefined || more.length > 0) continue;
    const { [meant]: value, ...rest } = aligned;
    aligned = { ...rest, [name]: value };
  }
  return aligned;
}

/**
 * Arguments that say the right thing in the wrong type: `"20"` for a number, `"true"` for a switch,
 * a list written as JSON text, `null` for what was left out. Returns them only if they then satisfy
 * the tool, and nothing for a call that stays wrong.
 */
export function repairArguments(tool: AgentTool, args: unknown): unknown {
  if (!isRecord(args)) return undefined;
  const known = recordAt(tool.parameters, 'properties');
  const required: unknown = Reflect.get(tool.parameters as object, 'required');
  const isLeftOut = ([name, value]: [string, unknown]) =>
    (value === null || (value === '' && typeOf(known?.[name]) !== 'string')) &&
    known !== undefined &&
    Object.hasOwn(known, name) &&
    !(Array.isArray(required) && required.includes(name));
  const given = Object.fromEntries(Object.entries(args).filter((entry) => !isLeftOut(entry)));
  const repaired = repairRuntimeToolInput(tool.parameters, given);
  return repaired.validation.valid ? repaired.value : undefined;
}

export const INCOMPLETE_ARGUMENTS =
  'Nothing was run: the arguments of this call are not complete JSON. They were cut off, or a quote ' +
  'inside a text was not escaped. Send the call again, and write a long file in several parts.';

/**
 * Whether the written arguments of a call break off, or a quote ends a text too early. The stream
 * parser makes the best of such text, so the call would run with half a command or half a file.
 * Looser mistakes, such as a comma too many, are left to that parser.
 */
export function isIncompleteJson(written: string): boolean {
  const text = written.trimStart();
  if (!text.startsWith('{')) return false;
  let depth = 0;
  let inText = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (inText) {
      if (char === '\\') index += 1;
      else if (char === '"') {
        inText = false;
        if (!AFTER_TEXT.test(text.slice(index + 1, index + 80))) return true;
      }
    } else if (char === '"') inText = true;
    else if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) return false;
    }
  }
  return true;
}

/** What may follow the closing quote of a text. */
const AFTER_TEXT = /^\s*(?:[,:}\]]|$)/u;

export function explainMissingTool(name: string, tools: readonly AgentTool[]): string {
  const names = tools.map((tool) => tool.name).join(', ');
  return `There is no tool ${name}.${names ? ` Available: ${names}.` : ''}`;
}

function describeParameters(schema: unknown): string {
  const properties = recordAt(schema, 'properties');
  if (!properties) return '';
  const required: unknown = Reflect.get(schema as object, 'required');
  const isRequired = (name: string) => Array.isArray(required) && required.includes(name);
  const fields = Object.entries(properties).map(
    ([name, property]) => `${name}${isRequired(name) ? '' : '?'}: ${typeOf(property)}`,
  );
  return `{ ${fields.join(', ')} }`;
}

function typeOf(schema: unknown): string {
  if (typeof schema !== 'object' || schema === null) return 'any';
  const constant: unknown = Reflect.get(schema, 'const');
  if (constant !== undefined) return JSON.stringify(constant);
  const values: unknown = Reflect.get(schema, 'enum');
  if (Array.isArray(values)) return values.map((value) => JSON.stringify(value)).join(' | ');
  const variants: unknown = Reflect.get(schema, 'anyOf');
  if (Array.isArray(variants)) return variants.map(typeOf).join(' | ');
  const type: unknown = Reflect.get(schema, 'type');
  if (type === 'array') return `${typeOf(Reflect.get(schema, 'items'))}[]`;
  if (type === 'object') return describeParameters(schema) || 'object';
  return typeof type === 'string' ? type : 'any';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recordAt(value: unknown, key: string): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const found: unknown = Reflect.get(value, key);
  return isRecord(found) ? found : undefined;
}
