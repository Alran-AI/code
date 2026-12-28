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

function recordAt(value: unknown, key: string): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const found: unknown = Reflect.get(value, key);
  return typeof found === 'object' && found !== null
    ? (found as Record<string, unknown>)
    : undefined;
}
