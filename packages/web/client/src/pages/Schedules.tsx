import { useState } from 'react';

import type { Overview, RunRecord, ScheduleView } from '../../../../schedule/src/types.ts';
import type { Bootstrap, Catalog } from '../../../src/shared/protocol.ts';
import { del, enc, post, useResource } from '../lib/api.ts';
import { baseName, money } from '../lib/format.ts';
import { follow, navigate } from '../lib/router.ts';
import { FolderField } from '../chat/NewSession.tsx';
import { attempt, Button, Dialog, Empty, IconButton, Loaded, Menu, Page, toast } from '../ui/components.tsx';

const REFRESH_MS = 3_000;
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const ACTIVE = new Set(['queued', 'starting', 'running']);

const stateOf = (schedule: ScheduleView): string =>
  schedule.activeRuns > 0
    ? 'running'
    : schedule.when.kind === 'once' && schedule.nextAt === null
      ? 'done'
      : schedule.enabled
        ? 'on'
        : 'paused';

/** A time as the schedule's clock shows it, with the zone when it is not the browser's. */
const time = (instant: number, zone: string): string =>
  `${new Date(instant).toLocaleString(undefined, { timeZone: zone, dateStyle: 'medium', timeStyle: 'short' })}${zone === ZONE ? '' : ` (${zone})`}`;

/** `1h30m`, as the form and the command line write durations. */
function written(ms: number): string {
  let left = Math.round(ms / 1000);
  let text = '';
  for (const [unit, size] of [['d', 86_400], ['h', 3_600], ['m', 60], ['s', 1]] as const) {
    if (left >= size) text += `${Math.floor(left / size)}${unit}`;
    left %= size;
  }
  return text;
}

/** The value of a `datetime-local` field for this instant in the zone. */
function wallTime(instant: number, zone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(instant)
      .map(({ type, value }) => [type, value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

const lasted = (run: RunRecord): string =>
  run.startedAt && run.endedAt ? written(Math.max(1_000, run.endedAt - run.startedAt)) : ACTIVE.has(run.status) ? 'going on' : '-';

const Badge = ({ value }: { value: string }) => <span className={`badge badge--${value}`}>{value}</span>;

function runNow(schedule: ScheduleView, done: () => void): void {
  attempt(async () => {
    const run = await post<RunRecord>(`/api/schedules/${enc(schedule.id)}/run`);
    toast(run.status === 'failed' ? (run.error ?? 'It did not start.') : run.status === 'queued' ? 'It waits for a free slot.' : 'Started in the background.');
    done();
  });
}

const toggle = (schedule: ScheduleView, done: () => void): void =>
  attempt(async () => {
    await post(`/api/schedules/${enc(schedule.id)}`, { enabled: !schedule.enabled });
    done();
  });

function ScheduleForm({ bootstrap, schedule, onClose, onSaved }: { bootstrap: Bootstrap; schedule?: ScheduleView; onClose: () => void; onSaved: () => void }) {
  const [cwd, setCwd] = useState(schedule?.cwd ?? bootstrap.projects.at(-1) ?? bootstrap.home);
  const [kind, setKind] = useState(schedule?.kind ?? 'ultra');
  const [when, setWhen] = useState(schedule?.when.kind === 'cron' ? 'cron' : schedule?.when.kind === 'once' ? 'at' : 'every');
  const [zone, setZone] = useState(schedule?.timezone ?? ZONE);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const catalog = useResource<Catalog>('/api/catalog');
  const ultra = kind === 'ultra';
  // Ultra takes models of custom providers that speak the OpenAI format.
  const models = [
    ...new Set(
      (catalog.data?.models ?? [])
        .filter((model) => !ultra || model.providerId.startsWith('custom_provider:'))
        .map((model) => `${ultra ? model.providerId.slice('custom_provider:'.length) : model.providerId}/${model.modelId}`),
    ),
  ];
  if (schedule?.model && schedule.kind === kind && !models.includes(schedule.model)) models.unshift(schedule.model);
  const zones = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  const due = schedule?.when;

  return (
    <Dialog title={schedule ? 'Edit schedule' : 'New schedule'} onClose={onClose}>
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const field = (name: string): string => String(data.get(name) ?? '').trim();
          // An edit says `null` to take a value away; a new schedule leaves it out.
          const optional = (name: string, key = name): Record<string, string | null> =>
            field(name) ? { [key]: field(name) } : schedule ? { [key]: null } : {};
          const body = {
            kind,
            cwd,
            text: field('text'),
            ...(field('name') ? { name: field('name') } : {}),
            [when]: field('value'),
            timezone: zone,
            ...optional('model'),
            ...optional('timeLimit'),
            ...(ultra
              ? { ...optional('budget', 'budgetUsd'), planOnly: data.get('planOnly') === 'on', network: data.get('network') === 'on' }
              : { permission: field('permission') }),
            ...(field('missed') ? { missed: field('missed') } : {}),
            overlap: data.get('overlap') === 'on',
            maxFailures: Number(field('maxFailures') || 3),
          };
          setBusy(true);
          setError('');
          post(schedule ? `/api/schedules/${enc(schedule.id)}` : '/api/schedules', body)
            .then(() => {
              onSaved();
              onClose();
            })
            .catch((problem: Error) => {
              setBusy(false);
              setError(problem.message);
            });
        }}
      >
        <label>
          What runs
          <select value={kind} onChange={(event) => setKind(event.target.value as 'ultra' | 'prompt')}>
            <option value="ultra">Ultra: a goal, until it is proven</option>
            <option value="prompt">One prompt (a single headless turn)</option>
          </select>
        </label>
        <label>
          {ultra ? 'Goal: what should be true at the end' : 'Prompt'}
          <textarea name="text" rows={4} required defaultValue={schedule?.text} autoFocus />
        </label>
        <FolderField bootstrap={bootstrap} value={cwd} onChange={setCwd} />
        {ultra && <p className="hint">Ultra needs a git repository with a commit.</p>}
        <div className="form__row">
          <label>
            When
            <select value={when} onChange={(event) => setWhen(event.target.value)}>
              <option value="every">Every so often</option>
              <option value="cron">By cron expression</option>
              <option value="at">Once, at a time</option>
            </select>
          </label>
          {when === 'at' ? (
            <label>
              Time
              <input key="at" name="value" type="datetime-local" required defaultValue={due?.kind === 'once' ? wallTime(due.at, schedule!.timezone) : ''} />
            </label>
          ) : when === 'cron' ? (
            <label>
              Cron expression
              <input key="cron" name="value" required placeholder="0 3 * * 1-5" defaultValue={due?.kind === 'cron' ? due.expression : ''} />
            </label>
          ) : (
            <label>
              Interval
              <input key="every" name="value" required placeholder="30m, 2h, 1d" defaultValue={due?.kind === 'interval' ? written(due.everyMs) : '1d'} />
            </label>
          )}
        </div>
        {when === 'cron' && <p className="hint">Minute, hour, day, month, weekday. Names such as mon-fri work.</p>}
        <label>
          Time zone
          <input list="schedule-zones" required value={zone} onChange={(event) => setZone(event.target.value)} />
          <datalist id="schedule-zones">
            {zones.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </label>
        <div className="form__row">
          {ultra && (
            <label>
              Budget in dollars per run
              <input name="budget" type="number" min="0.01" step="0.01" defaultValue={schedule ? (schedule.budgetUsd ?? '') : '5'} />
            </label>
          )}
          <label>
            {ultra ? 'Time limit (optional)' : 'Time limit per run'}
            <input name="timeLimit" required={!ultra} placeholder="30m" defaultValue={schedule ? (schedule.timeLimitMs ? written(schedule.timeLimitMs) : '') : ''} />
          </label>
          <label>
            {ultra ? 'Worker model' : 'Model'}
            <select name="model" key={`${kind}-${models.length}`} defaultValue={schedule?.kind === kind ? (schedule.model ?? '') : ''}>
              <option value="">Your default model</option>
              {models.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        </div>
        {ultra ? (
          <>
            <label className="toggle">
              <input type="checkbox" name="planOnly" defaultChecked={schedule?.planOnly} /> Plan only: build nothing
            </label>
            <label className="toggle">
              <input type="checkbox" name="network" defaultChecked={schedule?.network} /> Let workers and checks use the network
            </label>
          </>
        ) : (
          <label>
            Permission
            <select name="permission" defaultValue={schedule?.permission ?? 'smart'}>
              <option value="smart">Smart: a model approves, the rest is refused</option>
              <option value="full">Full access: everything is allowed, nobody is asked</option>
            </select>
          </label>
        )}
        <div className="form__row">
          <label>
            If a time is missed
            <select name="missed" defaultValue={schedule?.missed ?? ''}>
              <option value="">{when === 'at' ? 'Default: run once' : 'Default: skip'}</option>
              <option value="skip">Skip it</option>
              <option value="run-once">Run once, late</option>
            </select>
          </label>
          <label>
            Pause after failures in a row
            <input name="maxFailures" type="number" min="1" max="100" defaultValue={schedule?.maxFailures ?? 3} />
          </label>
        </div>
        <label className="toggle">
          <input type="checkbox" name="overlap" defaultChecked={schedule?.overlap} /> Start even while the run before is still going
        </label>
        <label>
          Name (optional)
          <input name="name" maxLength={80} defaultValue={schedule?.name} />
        </label>
        {error && (
          <p className="banner banner--error" role="alert">
            {error}
          </p>
        )}
        <div className="form__actions">
          <button type="submit" className="btn btn--primary" disabled={busy}>
            {busy ? 'Saving…' : schedule ? 'Save' : 'Create schedule'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function ConfirmDelete({ schedule, onClose, onDeleted }: { schedule: ScheduleView; onClose: () => void; onDeleted: () => void }) {
  return (
    <Dialog title="Delete schedule" onClose={onClose}>
      <p>
        Delete <strong>{schedule.name}</strong> and its history?
        {schedule.activeRuns > 0 && ' A run is going; it will be stopped.'}
      </p>
      <div className="form__actions">
        <Button onClick={onClose}>Keep</Button>
        <Button
          variant="danger"
          onClick={() =>
            attempt(async () => {
              await del(`/api/schedules/${enc(schedule.id)}?force=1`);
              onClose();
              onDeleted();
            })
          }
        >
          Delete
        </Button>
      </div>
    </Dialog>
  );
}

export function Schedules({ bootstrap }: { bootstrap: Bootstrap }) {
  const overview = useResource<Overview>('/api/schedules', REFRESH_MS);
  const [editing, setEditing] = useState<ScheduleView | 'new'>();
  const [deleting, setDeleting] = useState<ScheduleView>();
  return (
    <Page
      title="Schedules"
      actions={
        <Button variant="primary" icon="plus" onClick={() => setEditing('new')}>
          New schedule
        </Button>
      }
    >
      <Loaded resource={overview} label="Loading schedules">
        {({ schedules, daemon, settings }) => (
          <>
            {!daemon.running && schedules.some((entry) => entry.enabled && entry.nextAt !== null) && (
              <div className="banner banner--error banner--action" role="alert">
                <span>The scheduler is not running, so nothing starts by itself.</span>
                <Button
                  onClick={() =>
                    attempt(async () => {
                      await post('/api/scheduler', { action: 'start' });
                      overview.reload();
                    })
                  }
                >
                  Start scheduler
                </Button>
              </div>
            )}
            {schedules.length === 0 ? (
              <Empty title="No schedules yet" icon="clock">
                <p>Let an Ultra goal or a prompt run by itself: once, every so often, or by cron.</p>
                <p>
                  From a terminal: <code>alran schedule add --help</code>
                </p>
              </Empty>
            ) : (
              <ul className="rows card">
                {schedules.map((schedule) => (
                  <li key={schedule.id}>
                    <Badge value={stateOf(schedule)} />
                    <a className="rows__main" href={`/schedules/${enc(schedule.id)}`} onClick={follow}>
                      {schedule.name}
                      <small>
                        {schedule.whenText}
                        {schedule.nextAt === null ? '' : ` · next ${time(schedule.nextAt, schedule.timezone)}`}
                        {schedule.lastRun ? ` · last ${schedule.lastRun.status}` : ''} · {baseName(schedule.cwd)}
                      </small>
                    </a>
                    <IconButton icon="play" label={`Run ${schedule.name} now`} onClick={() => runNow(schedule, overview.reload)} />
                    <Menu
                      label={`Actions for ${schedule.name}`}
                      items={[
                        { label: schedule.enabled ? 'Pause' : 'Enable', icon: schedule.enabled ? 'pause' : 'clock', onSelect: () => toggle(schedule, overview.reload) },
                        { label: 'Edit', icon: 'edit', onSelect: () => setEditing(schedule) },
                        { label: 'Delete', icon: 'trash', danger: true, onSelect: () => setDeleting(schedule) },
                      ]}
                    />
                  </li>
                ))}
              </ul>
            )}
            <div className="scheduler">
              <span>{daemon.running ? `The scheduler is running (process ${daemon.pid}).` : 'The scheduler is off.'}</span>
              <label>
                Parallel runs{' '}
                <select
                  value={settings.maxParallel}
                  onChange={(event) =>
                    attempt(async () => {
                      await post('/api/scheduler', { maxParallel: Number(event.target.value) });
                      overview.reload();
                    })
                  }
                >
                  {Array.from({ length: 16 }, (_, index) => index + 1).map((count) => (
                    <option key={count} value={count}>
                      {count}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </>
        )}
      </Loaded>
      {editing && (
        <ScheduleForm bootstrap={bootstrap} {...(editing === 'new' ? {} : { schedule: editing })} onClose={() => setEditing(undefined)} onSaved={overview.reload} />
      )}
      {deleting && <ConfirmDelete schedule={deleting} onClose={() => setDeleting(undefined)} onDeleted={overview.reload} />}
    </Page>
  );
}

function RunLog({ runId, onClose }: { runId: string; onClose: () => void }) {
  const read = useResource<{ run: RunRecord; log: string }>(`/api/schedule-runs/${enc(runId)}`, 2_000);
  return (
    <Dialog title="Run log" onClose={onClose} wide>
      <Loaded resource={read} label="Loading the log">
        {({ run, log }) => (
          <>
            <p>
              <Badge value={run.status} /> {run.error}
            </p>
            <pre className="runlog" tabIndex={0}>
              {log || 'Nothing has been written yet.'}
            </pre>
            {ACTIVE.has(run.status) && (
              <div className="form__actions">
                <Button
                  variant="danger"
                  icon="stop"
                  disabled={run.cancelRequested}
                  onClick={() =>
                    attempt(async () => {
                      await post(`/api/schedule-runs/${enc(runId)}/cancel`);
                      read.reload();
                    })
                  }
                >
                  {run.cancelRequested ? 'Stopping…' : 'Cancel run'}
                </Button>
              </div>
            )}
          </>
        )}
      </Loaded>
    </Dialog>
  );
}

export function ScheduleDetail({ bootstrap, id }: { bootstrap: Bootstrap; id: string }) {
  const read = useResource<{ schedule: ScheduleView; runs: RunRecord[] }>(`/api/schedules/${enc(id)}`, REFRESH_MS);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [logOf, setLogOf] = useState<string>();
  const schedule = read.data?.schedule;
  return (
    <Page
      title={schedule?.name ?? 'Schedule'}
      actions={
        schedule && (
          <>
            <Button variant="primary" icon="play" onClick={() => runNow(schedule, read.reload)}>
              Run now
            </Button>
            <Button icon={schedule.enabled ? 'pause' : 'clock'} onClick={() => toggle(schedule, read.reload)}>
              {schedule.enabled ? 'Pause' : 'Enable'}
            </Button>
            <IconButton icon="edit" label="Edit" onClick={() => setEditing(true)} />
            <IconButton icon="trash" label="Delete" onClick={() => setDeleting(true)} />
          </>
        )
      }
    >
      <p>
        <a href="/schedules" onClick={follow}>
          All schedules
        </a>
      </p>
      <Loaded resource={read} label="Loading the schedule">
        {({ schedule: one, runs }) => (
          <>
            {one.pausedReason && <p className="banner banner--error">{one.pausedReason}</p>}
            <section className="card">
              <h2>
                <Badge value={stateOf(one)} /> {one.whenText}
              </h2>
              <p className="schedule__text">{one.text}</p>
              <dl className="facts">
                <dt>Next</dt>
                <dd>{one.nextAt === null ? '-' : time(one.nextAt, one.timezone)}</dd>
                <dt>Folder</dt>
                <dd>{one.cwd}</dd>
                <dt>Runs as</dt>
                <dd>{one.kind === 'ultra' ? `Ultra run${one.planOnly ? ', plan only' : ''}${one.network ? ', with network' : ''}` : `one prompt, ${one.permission === 'full' ? 'full access' : 'smart permission'}`}</dd>
                <dt>Model</dt>
                <dd>{one.model ?? 'your default model'}</dd>
                <dt>Limits</dt>
                <dd>
                  {[
                    one.budgetUsd === undefined ? (one.kind === 'ultra' ? '$5 (default of Ultra)' : '') : money(one.budgetUsd),
                    one.timeLimitMs === undefined ? '' : written(one.timeLimitMs),
                  ]
                    .filter(Boolean)
                    .join(', ')}
                </dd>
                <dt>If missed</dt>
                <dd>{one.missed === 'skip' ? 'skipped' : 'run once, late'}</dd>
                <dt>Overlap</dt>
                <dd>{one.overlap ? 'allowed' : 'one run at a time'}</dd>
                <dt>Failures</dt>
                <dd>
                  {one.failures} in a row, pauses at {one.maxFailures}
                </dd>
              </dl>
            </section>
            <section className="card">
              <h2>Runs</h2>
              {runs.length === 0 ? (
                <p className="hint">No runs yet.</p>
              ) : (
                <ul className="rows">
                  {runs.map((run) => (
                    <li key={run.id}>
                      <Badge value={run.status} />
                      <span className="rows__main">
                        {time(run.startedAt ?? run.createdAt, one.timezone)}
                        <small>
                          {run.trigger === 'manual' ? 'by hand' : run.trigger === 'missed' ? 'late' : 'on time'} · {lasted(run)}
                          {run.endedAt ? ` · ended ${new Date(run.endedAt).toLocaleTimeString(undefined, { timeZone: one.timezone, timeStyle: 'short' })}` : ''}
                          {run.costUsd === undefined ? '' : ` · ${money(run.costUsd)}`}
                          {run.branch ? ` · ${run.branch}` : ''}
                          {run.error ? ` · ${run.error}` : ''}
                        </small>
                      </span>
                      {run.ultraRunId && (
                        <a href={`/runs/${enc(run.ultraRunId)}`} onClick={follow}>
                          Run
                        </a>
                      )}
                      {run.sessionId && (
                        <a href={`/s/${enc(run.sessionId)}`} onClick={follow}>
                          Session
                        </a>
                      )}
                      <Button onClick={() => setLogOf(run.id)}>Log</Button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </Loaded>
      {editing && schedule && <ScheduleForm bootstrap={bootstrap} schedule={schedule} onClose={() => setEditing(false)} onSaved={read.reload} />}
      {deleting && schedule && <ConfirmDelete schedule={schedule} onClose={() => setDeleting(false)} onDeleted={() => navigate('/schedules', true)} />}
      {logOf && <RunLog runId={logOf} onClose={() => setLogOf(undefined)} />}
    </Page>
  );
}
