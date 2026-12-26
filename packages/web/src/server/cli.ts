/** Providers and plugins are managed by the `alran` command; the web runs it. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { Plugin, Providers } from '../shared/protocol.js';

const run = promisify(execFile);

export class AlranCli {
  constructor(
    private readonly command: readonly string[],
    private readonly env: NodeJS.ProcessEnv,
    private readonly cwd: string,
  ) {}

  async run(args: readonly string[]): Promise<string> {
    const [program = 'alran', ...first] = this.command;
    try {
      const { stdout } = await run(program, [...first, ...args], {
        cwd: this.cwd,
        env: this.env,
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      return stdout;
    } catch (error) {
      const failed = error as { stderr?: string; message: string };
      throw new Error(failed.stderr?.trim().split('\n').at(-1) || failed.message);
    }
  }

  private async json(args: readonly string[]): Promise<unknown> {
    return JSON.parse(await this.run([...args, '--json']));
  }

  async providers(): Promise<Providers> {
    const snapshot = (await this.json(['provider', 'list'])) as {
      providers?: Record<string, unknown>[];
    };
    return {
      providers: (snapshot.providers ?? []).map((provider) => ({
        id: String(provider.providerId ?? provider.id ?? provider.kind),
        name: String(provider.name ?? provider.providerId ?? provider.kind),
        kind: String(provider.kind ?? 'custom'),
        active: Boolean(provider.active ?? provider.selected ?? provider.enabled),
        models: Array.isArray(provider.models)
          ? provider.models.map((model) =>
              typeof model === 'string' ? model : String((model as { modelId?: string }).modelId),
            )
          : [],
      })),
    };
  }

  async plugins(): Promise<Plugin[]> {
    const listed = (await this.json(['plugin', 'list'])) as {
      installed?: Record<string, unknown>[];
    };
    return (listed.installed ?? []).map((plugin) => {
      const name = String(plugin.name ?? plugin.id);
      const store = plugin.marketplace ?? plugin.marketplaceName;
      return {
        id: String(plugin.pluginId ?? plugin.id ?? (store ? `${name}@${String(store)}` : name)),
        name: String(plugin.displayName ?? name),
        description: String(plugin.description ?? ''),
        enabled: plugin.enabled !== false,
      };
    });
  }

  async setPlugin(id: string, enabled: boolean): Promise<void> {
    if (id.startsWith('-')) throw new Error('Not a plugin name.');
    await this.run(['plugin', enabled ? 'enable' : 'disable', id]);
  }
}
