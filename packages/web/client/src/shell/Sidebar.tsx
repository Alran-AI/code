import { useMemo, useState } from 'react';

import type { SessionSummary } from '../../../src/shared/protocol.ts';
import { del, enc, post } from '../lib/api.ts';
import { ago, dayGroup } from '../lib/format.ts';
import { refreshSessions, sessionList } from '../lib/live.ts';
import { follow, navigate, useLocation } from '../lib/router.ts';
import { useStore } from '../lib/store.ts';
import { attempt, Button, Dialog, Failure, Loading, Menu, StatusDot } from '../ui/components.tsx';
import { Icon, type IconName } from '../ui/icons.tsx';

export const NAVIGATION: { path: string; label: string; icon: IconName }[] = [
  { path: '/runs', label: 'Ultra runs', icon: 'runs' },
  { path: '/agents', label: 'Agents', icon: 'agents' },
  { path: '/grid', label: 'Grid', icon: 'grid' },
  { path: '/git', label: 'Git', icon: 'branch' },
  { path: '/usage', label: 'Usage', icon: 'usage' },
  { path: '/catalog', label: 'Models & plugins', icon: 'plug' },
  { path: '/prompts', label: 'Prompts', icon: 'book' },
  { path: '/health', label: 'Health', icon: 'health' },
  { path: '/settings', label: 'Settings', icon: 'settings' },
];

interface Group {
  name: string;
  key: string;
  sessions: SessionSummary[];
}

/** Pinned first, then projects by their latest activity. */
export function groupSessions(sessions: readonly SessionSummary[]): Group[] {
  const pinned = sessions.filter((session) => session.pinned);
  const projects = new Map<string, Group>();
  for (const session of sessions) {
    if (session.pinned) continue;
    const group = projects.get(session.cwd) ?? { name: session.project, key: session.cwd, sessions: [] };
    group.sessions.push(session);
    projects.set(session.cwd, group);
  }
  return [...(pinned.length ? [{ name: 'Pinned', key: 'pinned', sessions: pinned }] : []), ...projects.values()];
}

const SHOWN = 30;

function Row({ session, active, onRename, onDelete }: { session: SessionSummary; active: boolean; onRename: () => void; onDelete: () => void }) {
  const mark = (patch: object): void =>
    attempt(async () => {
      await post(`/api/sessions/${enc(session.id)}/mark`, patch);
      await refreshSessions();
    });
  return (
    <li className={active ? 'srow srow--on' : 'srow'}>
      <a href={`/s/${enc(session.id)}`} onClick={follow} aria-current={active ? 'page' : undefined} title={`${session.title}\n${session.cwd}`}>
        <StatusDot status={session.status} />
        <span className="srow__title">{session.title}</span>
        <span className="srow__time">{ago(session.updatedAt)}</span>
      </a>
      <Menu
        label={`Actions for ${session.title}`}
        items={[
          { label: 'Rename', icon: 'edit', onSelect: onRename },
          { label: session.pinned ? 'Unpin' : 'Pin', icon: 'pin', onSelect: () => mark({ pinned: !session.pinned }) },
          { label: session.archived ? 'Unarchive' : 'Archive', icon: 'archive', onSelect: () => mark({ archived: !session.archived }) },
          { label: 'Delete', icon: 'trash', danger: true, onSelect: onDelete },
        ]}
      />
    </li>
  );
}

export function Sidebar({ onPalette }: { onPalette: () => void }) {
  const list = useStore(sessionList);
  const { path } = useLocation();
  const [filter, setFilter] = useState('');
  const [archived, setArchived] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [renaming, setRenaming] = useState<SessionSummary>();
  const [deleting, setDeleting] = useState<SessionSummary>();
  const active = path.startsWith('/s/') ? decodeURIComponent(path.slice(3)) : '';

  const groups = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return groupSessions(
      (list.data ?? []).filter(
        (session) =>
          session.archived === archived &&
          (!needle || `${session.title} ${session.project}`.toLowerCase().includes(needle)),
      ),
    );
  }, [list.data, filter, archived]);
  const hasArchived = list.data?.some((session) => session.archived);

  return (
    <>
      <div className="side__top">
        <a className="btn btn--primary side__new" href="/new" onClick={follow}>
          <Icon name="plus" /> New session
        </a>
        <button type="button" className="side__search" onClick={onPalette}>
          <Icon name="search" /> Search <kbd>Ctrl K</kbd>
        </button>
        <nav aria-label="Sections">
          <ul>
            {NAVIGATION.map((item) => (
              <li key={item.path}>
                <a className={path.startsWith(item.path) ? 'nav nav--on' : 'nav'} href={item.path} onClick={follow} aria-current={path.startsWith(item.path) ? 'page' : undefined}>
                  <Icon name={item.icon} />
                  {item.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>
      </div>
      <div className="side__filter">
        <input type="search" value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Filter sessions" aria-label="Filter sessions" />
      </div>
      <nav className="side__list" aria-label="Sessions">
        {!list.data && !list.error && <Loading label="Loading sessions" />}
        {!list.data && list.error && <Failure error={list.error} retry={() => void refreshSessions()} />}
        {list.data && groups.length === 0 && (
          <p className="side__empty">{filter ? 'Nothing matches.' : archived ? 'Nothing is archived.' : 'No sessions yet. Start one here or in the terminal.'}</p>
        )}
        {groups.map((group) => {
          const all = expanded[group.key] || Boolean(filter);
          const shown = all ? group.sessions : group.sessions.slice(0, SHOWN);
          let day = '';
          return (
            <section key={group.key} aria-label={group.name}>
              <h2 title={group.key === 'pinned' ? undefined : group.key}>{group.name}</h2>
              <ul>
                {shown.map((session) => {
                  const next = group.key === 'pinned' ? '' : dayGroup(session.updatedAt);
                  const header = next !== day ? (day = next) : '';
                  return (
                    <RowWithDay key={session.id} day={header}>
                      <Row session={session} active={session.id === active} onRename={() => setRenaming(session)} onDelete={() => setDeleting(session)} />
                    </RowWithDay>
                  );
                })}
              </ul>
              {shown.length < group.sessions.length && (
                <button type="button" className="side__more" onClick={() => setExpanded((old) => ({ ...old, [group.key]: true }))}>
                  Show {group.sessions.length - shown.length} more
                </button>
              )}
            </section>
          );
        })}
        {(hasArchived || archived) && (
          <button type="button" className="side__more" onClick={() => setArchived((value) => !value)}>
            {archived ? 'Back to sessions' : 'Show archived'}
          </button>
        )}
      </nav>
      {renaming && (
        <Dialog title="Rename session" onClose={() => setRenaming(undefined)}>
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              const title = new FormData(event.currentTarget).get('title') as string;
              setRenaming(undefined);
              attempt(async () => {
                await post(`/api/sessions/${enc(renaming.id)}/mark`, { title });
                await refreshSessions();
              });
            }}
          >
            <label>
              Name
              <input name="title" defaultValue={renaming.title} autoFocus maxLength={200} />
            </label>
            <p className="hint">The name is kept by the web; the terminal shows its own title.</p>
            <div className="form__actions">
              <button type="submit" className="btn btn--primary">
                Save
              </button>
            </div>
          </form>
        </Dialog>
      )}
      {deleting && (
        <Dialog title="Delete session?" onClose={() => setDeleting(undefined)}>
          <p>“{deleting.title}” and its history are removed for the terminal too. This cannot be undone.</p>
          <div className="form__actions">
            <Button onClick={() => setDeleting(undefined)}>Keep it</Button>
            <Button
              variant="danger"
              onClick={() => {
                setDeleting(undefined);
                attempt(async () => {
                  await del(`/api/sessions/${enc(deleting.id)}`);
                  if (deleting.id === active) navigate('/');
                  await refreshSessions();
                });
              }}
            >
              Delete
            </Button>
          </div>
        </Dialog>
      )}
    </>
  );
}

function RowWithDay({ day, children }: { day: string; children: React.ReactNode }) {
  return (
    <>
      {day && (
        <li className="side__day" role="presentation">
          {day}
        </li>
      )}
      {children}
    </>
  );
}
