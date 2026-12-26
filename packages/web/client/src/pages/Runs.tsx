import { useState } from 'react';

import type { Bootstrap, Catalog, RunSummary, Schedule } from '../../../src/shared/protocol.ts';
import { del, enc, post, useResource } from '../lib/api.ts';
import { ago, baseName, duration, money } from '../lib/format.ts';
import { runsVersion } from '../lib/live.ts';
import { follow, navigate, useLocation } from '../lib/router.ts';
import { useStore } from '../lib/store.ts';
import { FolderField } from '../chat/NewSession.tsx';
import { attempt, Button, Dialog, Empty, IconButton, Loaded, Page, toast } from '../ui/components.tsx';

export function RunStatus({ status, stuck }: { status: string; stuck?: boolean }) {
  return (
    <>
      <span className={`badge badge--${status}`}>{status === 'left' ? 'left alone' : status}</span>
      {stuck && <span className="badge badge--stuck">stuck</span>}
    </>
  );
}

export function Progress({ proven, total }: { proven: number; total: number }) {
  return (
    <span className="progress" title={`${proven} of ${total} criteria proven`}>
      <span className="progress__track" role="progressbar" aria-label="Criteria proven" aria-valuemin={0} aria-valuemax={total} aria-valuenow={proven}>
        <span style={{ width: `${total ? (proven / total) * 100 : 0}%` }} />
      </span>
      {total ? `${proven} of ${total} proven` : 'no criteria yet'}
    </span>
  );
}

function NewRun({ bootstrap, onClose }: { bootstrap: Bootstrap; onClose: () => void }) {
  const [cwd, setCwd] = useState(bootstrap.projects.at(-1) ?? bootstrap.home);
  const [busy, setBusy] = useState(false);
  const catalog = useResource<Catalog>('/api/catalog');
  // Ultra takes models of custom providers that speak the OpenAI format.
  const workers = catalog.data?.models.filter((model) => model.providerId.startsWith('custom_provider:')) ?? [];
  const names = [...new Set(workers.map((model) => `${model.providerId.slice('custom_provider:'.length)}/${model.modelId}`))];
  return (
    <Dialog title="New Ultra run" onClose={onClose}>
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const at = data.get('at') as string;
          setBusy(true);
          post<{ runId?: string }>('/api/runs', {
            cwd,
            goal: data.get('goal'),
            budget: data.get('budget'),
            ...(data.get('worker') ? { worker: data.get('worker') } : {}),
            planOnly: data.get('planOnly') === 'on',
            ...(at ? { at: new Date(at).getTime() } : {}),
          })
            .then(({ runId }) => {
              runsVersion.set((value) => value + 1);
              onClose();
              if (runId) navigate(`/runs/${enc(runId)}`);
              else toast('The run is scheduled.');
            })
            .catch((error: Error) => {
              setBusy(false);
              toast(error.message);
            });
        }}
      >
        <FolderField bootstrap={bootstrap} value={cwd} onChange={setCwd} />
        <p className="hint">The folder has to be a git repository with a commit.</p>
        <label>
          Goal: what should be true at the end
          <textarea name="goal" rows={4} required autoFocus />
        </label>
        <div className="form__row">
          <label>
            Budget in dollars
            <input name="budget" type="number" min="0.01" step="0.01" defaultValue="5" required />
          </label>
          <label>
            Worker model
            <select name="worker">
              <option value="">Your default model</option>
              {names.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="toggle">
          <input type="checkbox" name="planOnly" /> Plan only: find out what has to be true, build nothing
        </label>
        <label>
          Start later (optional; needs the web server running then)
          <input type="datetime-local" name="at" />
        </label>
        <div className="form__actions">
          <button type="submit" className="btn btn--primary" disabled={busy}>
            {busy ? 'Starting…' : 'Start run'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function Runs({ bootstrap }: { bootstrap: Bootstrap }) {
  const { query } = useLocation();
  const version = useStore(runsVersion);
  const runs = useResource<{ runs: RunSummary[]; schedules: Schedule[] }>('/api/runs', 15_000, version);
  const creating = query.get('new') === '1';
  return (
    <Page
      title="Ultra runs"
      actions={
        bootstrap.ultra && (
          <Button variant="primary" icon="plus" onClick={() => navigate('/runs?new=1')}>
            New run
          </Button>
        )
      }
    >
      <Loaded resource={runs}>
        {({ runs: list, schedules }) => (
          <>
            {schedules.length > 0 && (
              <section className="card">
                <h2>Scheduled</h2>
                <ul className="rows">
                  {schedules.map((schedule) => (
                    <li key={schedule.id}>
                      <span className={`badge badge--${schedule.state}`}>{schedule.state}</span>
                      <span className="rows__main">
                        {schedule.goal}
                        <small>
                          {new Date(schedule.at).toLocaleString()} · {baseName(schedule.cwd)}
                          {schedule.planOnly ? ' · plan only' : ''}
                          {schedule.error ? ` · ${schedule.error}` : ''}
                        </small>
                      </span>
                      {schedule.runId && (
                        <a href={`/runs/${enc(schedule.runId)}`} onClick={follow}>
                          Open run
                        </a>
                      )}
                      <IconButton icon="trash" label="Remove from the schedule" onClick={() => attempt(async () => { await del(`/api/schedules/${enc(schedule.id)}`); runs.reload(); })} />
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {list.length === 0 ? (
              <Empty title="No runs yet" icon="runs">
                <p>
                  A run takes a goal to a proven branch. Start one here, or with <code>alran ultra "…"</code> in a project.
                </p>
              </Empty>
            ) : (
              <ul className="runlist">
                {list.map((run) => (
                  <li key={run.runId}>
                    <a href={`/runs/${enc(run.runId)}`} onClick={follow}>
                      <span className="runlist__title">{run.title}</span>
                      <RunStatus status={run.status} stuck={run.stuck} />
                      <Progress proven={run.proven} total={run.total} />
                      <span className="runlist__meta">
                        {baseName(run.project)} · {money(run.usd)}
                        {run.limitUsd === null ? '' : ` of ${money(run.limitUsd)}`} · {duration(run.elapsedMs)} · {ago(run.createdAt)}
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </Loaded>
      {creating && <NewRun bootstrap={bootstrap} onClose={() => navigate('/runs', true)} />}
    </Page>
  );
}
