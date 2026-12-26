/** Where the server listens: command line, then environment, then config.yaml, then the default. */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { parse } from 'yaml';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 4747;

export interface Settings {
  readonly host: string;
  readonly port: number;
}

function port(value: unknown, from: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > 65_535) {
    throw new Error(`The port from ${from} is not a number between 0 and 65535: ${String(value)}`);
  }
  return number;
}

function configBlock(dataDir: string): { host?: unknown; port?: unknown } {
  let text: string;
  try {
    text = readFileSync(path.join(dataDir, 'config.yaml'), 'utf8');
  } catch {
    return {};
  }
  try {
    const web = (parse(text) as { web?: unknown } | null)?.web;
    return web && typeof web === 'object' ? web : {};
  } catch {
    throw new Error(`config.yaml in ${dataDir} cannot be read. Check it with \`alran doctor\`.`);
  }
}

export function resolveSettings(
  flags: { host?: string; port?: string },
  env: NodeJS.ProcessEnv,
  dataDir: string,
): Settings {
  const config = configBlock(dataDir);
  const host =
    flags.host ||
    env.ALRAN_WEB_HOST ||
    (typeof config.host === 'string' && config.host) ||
    DEFAULT_HOST;
  return {
    host,
    port:
      port(flags.port, '--port') ??
      port(env.ALRAN_WEB_PORT, 'ALRAN_WEB_PORT') ??
      port(config.port, 'config.yaml') ??
      DEFAULT_PORT,
  };
}
