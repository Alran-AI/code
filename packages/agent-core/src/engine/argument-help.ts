import type { AgentTool } from '@earendil-works/pi-agent-core';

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

/** Names that other tools and other agents use for the same thing, so models mix them up. */
const SAME_MEANING = [
  ['path', 'file_path', 'filePath', 'filepath', 'filename', 'file'],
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
