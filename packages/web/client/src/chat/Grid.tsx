import type { Bootstrap } from '../../../src/shared/protocol.ts';
import { enc } from '../lib/api.ts';
import { sessionList } from '../lib/live.ts';
import { follow, navigate, useLocation } from '../lib/router.ts';
import { useStore } from '../lib/store.ts';
import { Empty, Failure, IconButton, Loading, Page, StatusDot } from '../ui/components.tsx';
import { ChatView } from './ChatView.tsx';

const MAX = 6;

export function Grid({ bootstrap: _bootstrap }: { bootstrap: Bootstrap }) {
  const { query } = useLocation();
  const list = useStore(sessionList);
  const ids = (query.get('ids') ?? '').split(',').filter(Boolean).slice(0, MAX);
  const show = (next: string[]): void => {
    localStorage.setItem('alran.grid', next.join(','));
    navigate(`/grid${next.length ? `?ids=${next.map(enc).join(',')}` : ''}`, true);
  };
  if (!query.has('ids')) {
    const saved = (localStorage.getItem('alran.grid') ?? '').split(',').filter(Boolean);
    if (saved.length && list.data) {
      const known = saved.filter((id) => list.data!.some((session) => session.id === id));
      if (known.length) queueMicrotask(() => show(known));
    }
  }
  const sessions = list.data ?? [];
  return (
    <Page
      title="Grid"
      actions={
        ids.length < MAX && sessions.length > 0 ? (
          <select value="" aria-label="Add a session to the grid" onChange={(event) => event.target.value && show([...ids, event.target.value])}>
            <option value="">Add a session…</option>
            {sessions
              .filter((session) => !ids.includes(session.id) && !session.archived)
              .slice(0, 60)
              .map((session) => (
                <option key={session.id} value={session.id}>
                  {session.project}: {session.title.slice(0, 60)}
                </option>
              ))}
          </select>
        ) : undefined
      }
    >
      {!list.data && !list.error && <Loading />}
      {!list.data && list.error && <Failure error={list.error} />}
      {list.data && ids.length === 0 && (
        <Empty title="Watch up to six sessions side by side" icon="grid">
          <p>{sessions.length ? 'Add them with the list above.' : 'There are no sessions yet.'}</p>
        </Empty>
      )}
      <div className={`grid grid--${Math.min(ids.length, 3)}`}>
        {ids.map((id) => {
          const session = sessions.find((item) => item.id === id);
          return (
            <section key={id} className="grid__cell" aria-label={session?.title ?? 'Session'}>
              <header>
                {session && <StatusDot status={session.status} />}
                <a href={`/s/${enc(id)}`} onClick={follow}>
                  {session?.title ?? 'Session'}
                </a>
                <IconButton icon="close" label="Remove from the grid" size={14} onClick={() => show(ids.filter((item) => item !== id))} />
              </header>
              <ChatView id={id} compact />
            </section>
          );
        })}
      </div>
    </Page>
  );
}
