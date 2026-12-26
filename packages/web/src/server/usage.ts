/** Tokens and cost per model and day, summed from what ACP reports per session. */
import type { SessionSummary, UsageReport, UsageRow } from '../shared/protocol.js';
import type { MetaStore } from './meta.js';
import type { Sessions } from './sessions.js';

const MAX_SESSIONS = 300;
const AT_ONCE = 4;
const ANSWER_WITHIN_MS = 700;
const ABANDONED_MS = 6_000;

type SessionUsage = Awaited<ReturnType<Sessions['usageOf']>>;

export class UsageReader {
  private readonly cache = new Map<string, { updatedAt: number; usage: SessionUsage }>();

  constructor(
    private readonly sessions: Sessions,
    private readonly meta: MetaStore,
  ) {}

  private reading: Promise<void> | undefined;
  private wanted: SessionSummary[] = [];
  private askedAt = 0;

  /**
   * One usage request per session takes a while for hundreds of them. They run
   * behind the answer, which says how many are still to come.
   */
  async report(): Promise<UsageReport> {
    this.askedAt = Date.now();
    await this.sessions.refresh(1_000);
    this.wanted = this.sessions.recent(MAX_SESSIONS);
    this.reading ??= this.readMissing().finally(() => (this.reading = undefined));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.reading, new Promise((done) => (timer = setTimeout(done, ANSWER_WITHIN_MS)))]);
    clearTimeout(timer);

    const known = this.wanted.flatMap((session) => {
      const cached = this.cache.get(session.id);
      return cached ? [{ session, usage: cached.usage }] : [];
    });
    return {
      ...sumUsage(known.map(({ usage }) => usage), this.meta.value.rates),
      sessions: known
        .flatMap(({ session, usage }) =>
          usage.context
            ? [{ id: session.id, title: session.title, used: usage.context.used, size: usage.context.size, at: session.updatedAt }]
            : [],
        )
        .sort((a, b) => b.at - a.at)
        .slice(0, 20)
        .map(({ at: _at, ...session }) => session),
      scanned: known.length,
      pending: this.wanted.filter((session) => this.cache.get(session.id)?.updatedAt !== session.updatedAt).length,
    };
  }

  private async readMissing(): Promise<void> {
    const missing = this.wanted.filter((session) => this.cache.get(session.id)?.updatedAt !== session.updatedAt);
    // Counting stops when nobody looks any more; what was counted is kept.
    for (let at = 0; at < missing.length && Date.now() - this.askedAt < ABANDONED_MS; at += AT_ONCE) {
      await Promise.all(
        missing.slice(at, at + AT_ONCE).map(async (session) => {
          try {
            const usage = await this.sessions.usageOf(session.id);
            this.cache.set(session.id, { updatedAt: session.updatedAt, usage });
          } catch {
            // One unreadable session does not hide the others, and is not asked for again.
            this.cache.set(session.id, { updatedAt: session.updatedAt, usage: { rows: [], context: null } as unknown as SessionUsage });
          }
        }),
      );
    }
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
