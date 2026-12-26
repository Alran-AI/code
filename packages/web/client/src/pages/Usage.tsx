import { useEffect, useState } from 'react';

import type { UsageReport } from '../../../src/shared/protocol.ts';
import { enc, useResource } from '../lib/api.ts';
import { count, money } from '../lib/format.ts';
import { follow } from '../lib/router.ts';
import { Empty, Loaded, Page } from '../ui/components.tsx';

export function Usage() {
  const [every, setEvery] = useState(2_000);
  const usage = useResource<UsageReport>('/api/usage', every);
  const pending = usage.data?.pending;
  // Look often while sessions are still being added up, then rarely.
  useEffect(() => setEvery(pending === 0 ? 60_000 : 2_000), [pending]);
  return (
    <Page title="Usage">
      <Loaded resource={usage} label="Adding up the sessions">
        {(report) => {
          const progress = report.pending > 0 && (
            <p className="hint" role="status">
              Still adding up {report.pending.toLocaleString('en')} sessions…
            </p>
          );
          if (report.rows.length === 0) {
            if (progress) return progress;
            return (
              <Empty title="No usage yet" icon="usage">
                <p>Tokens and cost appear after the first answer of a model.</p>
              </Empty>
            );
          }
          const days = [...new Set(report.rows.map((row) => row.day))].slice(0, 30).reverse();
          const totalOf = (day: string): number => report.rows.filter((row) => row.day === day).reduce((sum, row) => sum + row.input + row.output, 0);
          const peak = Math.max(1, ...days.map(totalOf));
          const all = report.rows.reduce((sum, row) => ({ input: sum.input + row.input, output: sum.output + row.output, cost: sum.cost + row.costUsd }), { input: 0, output: 0, cost: 0 });
          return (
            <>
              {progress}
              <p className="hint">The newest 300 sessions are counted.</p>
              <div className="stats">
                <p>
                  <strong>{count(all.input)}</strong> input tokens
                </p>
                <p>
                  <strong>{count(all.output)}</strong> output tokens
                </p>
                <p>
                  <strong>{money(all.cost)}</strong> cost
                </p>
                <p>
                  <strong>{report.scanned}</strong> sessions
                </p>
              </div>
              <section className="card">
                <h2>Tokens per day</h2>
                <div className="bars">
                  {days.map((day) => (
                    <div key={day} title={`${day}: ${count(totalOf(day))} tokens`}>
                      <span style={{ height: `${(totalOf(day) / peak) * 100}%` }} />
                      <small>{day.slice(5)}</small>
                    </div>
                  ))}
                </div>
              </section>
              <section className="card">
                <h2>Per model and day</h2>
                <div className="table-scroll" tabIndex={0}>
                  <table className="table table--stack">
                    <thead>
                      <tr>
                        <th>Day</th>
                        <th>Model</th>
                        <th className="num">Input</th>
                        <th className="num">Output</th>
                        <th className="num">Cached</th>
                        <th className="num">Cost</th>
                        <th className="num">tok/s</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.rows.map((row) => (
                        <tr key={`${row.day} ${row.model}`}>
                          <td data-label="Day">{row.day}</td>
                          <td data-label="Model">{row.model.replace(/^custom_provider:/u, '')}</td>
                          <td className="num" data-label="Input">{count(row.input)}</td>
                          <td className="num" data-label="Output">{count(row.output)}</td>
                          <td className="num" data-label="Cached">{count(row.cacheRead)}</td>
                          <td className="num" data-label="Cost">{money(row.costUsd)}</td>
                          <td className="num" data-label="tok/s">{row.tokensPerSecond ?? '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="hint">Speed is measured only for turns sent from the web.</p>
              </section>
              <section className="card">
                <h2>Context per session</h2>
                <ul className="rows">
                  {report.sessions.map((session) => (
                    <li key={session.id}>
                      <a className="rows__main" href={`/s/${enc(session.id)}`} onClick={follow}>
                        {session.title}
                      </a>
                      <span className="meter">
                        <span className="meter__bar" role="meter" aria-label="Context used" aria-valuemin={0} aria-valuemax={session.size} aria-valuenow={session.used}>
                          <span style={{ width: `${Math.min(100, (session.used / session.size) * 100)}%` }} />
                        </span>
                        {count(session.used)} / {count(session.size)}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            </>
          );
        }}
      </Loaded>
    </Page>
  );
}
