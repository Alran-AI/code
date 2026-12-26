/** Tokens and cost per model and day, summed from what ACP reports per session. */
import type { SessionSummary, UsageReport, UsageRow } from '../shared/protocol.js';
import type { MetaStore } from './meta.js';
import type { Sessions } from './sessions.js';

const MAX_SESSIONS = 300;
const AT_ONCE = 6;

type SessionUsage = Awaited<ReturnType<Sessions['usageOf']>>;

export class UsageReader {
  private readonly cache = new Map<string, { updatedAt: number; usage: SessionUsage }>();

  constructor(
    private readonly sessions: Sessions,
    private readonly meta: MetaStore,
  ) {}

  async report(): Promise<UsageReport> {
    const list = (await this.sessions.list()).slice(0, MAX_SESSIONS);
    const usages: [SessionSummary, SessionUsage][] = [];
    for (let at = 0; at < list.length; at += AT_ONCE) {
      await Promise.all(
        list.slice(at, at + AT_ONCE).map(async (session) => {
          const cached = this.cache.get(session.id);
          if (cached && cached.updatedAt === session.updatedAt) {
            usages.push([session, cached.usage]);
            return;
          }
          try {
            const usage = await this.sessions.usageOf(session.id);
            this.cache.set(session.id, { updatedAt: session.updatedAt, usage });
            usages.push([session, usage]);
          } catch {
            // One unreadable session does not hide the others.
          }
        }),
      );
    }
    return { ...sumUsage(usages.map(([, usage]) => usage), this.meta.value.rates), sessions: usages
      .flatMap(([session, usage]) =>
        usage.context
          ? [{ id: session.id, title: session.title, used: usage.context.used, size: usage.context.size, at: session.updatedAt }]
          : [],
      )
      .sort((a, b) => b.at - a.at)
      .slice(0, 20)
      .map(({ at: _at, ...session }) => session), scanned: usages.length };
  }
}

export function sumUsage(
  usages: readonly Pick<SessionUsage, 'rows'>[],
  rates: Readonly<Record<string, { sum: number; count: number }>>,
): { rows: UsageRow[] } {
  const totals = new Map<string, UsageRow>();
  for (const usage of usages) {
    for (const row of usage.rows) {
      const day = row.ts ? new Date(row.ts).toISOString().slice(0, 10) : 'unknown';
      const model = row.model ?? 'unknown';
      const key = `${day} ${model}`;
      const total =
        totals.get(key) ?? { day, model, input: 0, output: 0, cacheRead: 0, costUsd: 0 };
      total.input += row.inputTokens ?? 0;
      total.output += row.outputTokens ?? 0;
      total.cacheRead += row.cacheReadTokens ?? 0;
      total.costUsd += row.costUsd ?? 0;
      totals.set(key, total);
    }
  }
  for (const [key, total] of totals) {
    const bare = `${total.day} ${total.model.split('/').at(-1) ?? total.model}`;
    const rate = rates[key] ?? rates[bare];
    if (rate?.count) total.tokensPerSecond = Math.round((rate.sum / rate.count) * 10) / 10;
  }
  return {
    rows: [...totals.values()].sort(
      (a, b) => b.day.localeCompare(a.day) || a.model.localeCompare(b.model),
    ),
  };
}
