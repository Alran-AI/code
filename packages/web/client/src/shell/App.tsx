import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { Bootstrap } from '../../../src/shared/protocol.ts';
import { ApiError, api, enc, post, whenSignedOut } from '../lib/api.ts';
import { connect, onNotify, online, refreshSessions, sessionList } from '../lib/live.ts';
import { follow, navigate, useLocation } from '../lib/router.ts';
import { useStore } from '../lib/store.ts';
import { ChatView } from '../chat/ChatView.tsx';
import { Grid } from '../chat/Grid.tsx';
import { NewSession } from '../chat/NewSession.tsx';
import { Agents } from '../pages/Agents.tsx';
import { Catalog } from '../pages/Catalog.tsx';
import { Git } from '../pages/Git.tsx';
import { Health } from '../pages/Health.tsx';
import { Login } from '../pages/Login.tsx';
import { Prompts } from '../pages/Prompts.tsx';
import { RunBoard } from '../pages/RunBoard.tsx';
import { Runs } from '../pages/Runs.tsx';
import { ScheduleDetail, Schedules } from '../pages/Schedules.tsx';
import { Settings } from '../pages/Settings.tsx';
import { Usage } from '../pages/Usage.tsx';
import { Empty, Failure, IconButton, Loading, Toasts } from '../ui/components.tsx';
import { Icon, Logo } from '../ui/icons.tsx';
import { Palette } from './Palette.tsx';
import { Sidebar } from './Sidebar.tsx';

type Theme = 'light' | 'dark';

function Home({ bootstrap }: { bootstrap: Bootstrap }) {
  const list = useStore(sessionList);
  const latest = list.data?.find((session) => !session.archived);
  useEffect(() => {
    if (latest) navigate(`/s/${enc(latest.id)}`, true);
  }, [latest]);
  if (!list.data) {
    return list.error ? <Failure error={list.error} retry={() => void refreshSessions()} /> : <Loading label="Loading sessions" />;
  }
  return latest ? <Loading /> : <NewSession bootstrap={bootstrap} empty />;
}

function Screen({ bootstrap, theme, onTheme, onSignOut }: { bootstrap: Bootstrap; theme: Theme; onTheme: () => void; onSignOut: () => void }) {
  const { path } = useLocation();
  const [, section, id] = path.split('/');
  switch (section) {
    case '':
      return <Home bootstrap={bootstrap} />;
    case 'new':
      return <NewSession bootstrap={bootstrap} />;
    case 's':
      return id ? <ChatView key={id} id={decodeURIComponent(id)} /> : <Home bootstrap={bootstrap} />;
    case 'runs':
      return id ? <RunBoard key={id} id={decodeURIComponent(id)} /> : <Runs bootstrap={bootstrap} />;
    case 'schedules':
      return id ? <ScheduleDetail key={id} id={decodeURIComponent(id)} bootstrap={bootstrap} /> : <Schedules bootstrap={bootstrap} />;
    case 'agents':
      return <Agents bootstrap={bootstrap} />;
    case 'grid':
      return <Grid bootstrap={bootstrap} />;
    case 'git':
      return <Git bootstrap={bootstrap} />;
    case 'usage':
      return <Usage />;
    case 'catalog':
      return <Catalog />;
    case 'prompts':
      return <Prompts />;
    case 'health':
      return <Health />;
    case 'settings':
      return <Settings bootstrap={bootstrap} theme={theme} onTheme={onTheme} onSignOut={onSignOut} />;
    default:
      return (
        <Empty title="There is no such page" icon="alert">
          <a href="/" onClick={follow}>
            Go to the start
          </a>
        </Empty>
      );
  }
}

/** The project folders known at start and those of the sessions since, the latest used last. */
function withCurrentProjects(bootstrap: Bootstrap, sessions: readonly { cwd: string; updatedAt: number }[]): Bootstrap {
  const used = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt).map((session) => session.cwd);
  const projects = [...new Set([...used, ...[...bootstrap.projects].reverse()])].reverse();
  return { ...bootstrap, projects };
}

function Shell({ bootstrap: initial, onSignOut }: { bootstrap: Bootstrap; onSignOut: () => void }) {
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem('alran.theme') as Theme | null) ?? initial.preferences.theme ?? 'light');
  const [palette, setPalette] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const list = useStore(sessionList);
  const bootstrap = useMemo(() => withCurrentProjects(initial, list.data ?? []), [initial, list.data]);
  const connected = useStore(online);
  const { path } = useLocation();
  const current = useRef(path);
  current.current = path;
  const working = list.data?.some((session) => session.status === 'running') ?? false;
  const waiting = list.data?.filter((session) => session.status === 'needs-you').length ?? 0;

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('alran.theme', theme);
  }, [theme]);
  const toggleTheme = useCallback(() => {
    setTheme((old) => {
      const next = old === 'light' ? 'dark' : 'light';
      void post('/api/preferences', { theme: next }).catch(() => undefined);
      return next;
    });
  }, []);

  useEffect(() => {
    const stop = connect();
    void refreshSessions();
    return stop;
  }, []);
  useEffect(() => setDrawer(false), [path]);
  useEffect(() => {
    const keys = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPalette((open) => !open);
      } else if (event.key === 'Escape') setDrawer(false);
    };
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  }, []);
  useEffect(
    () =>
      onNotify((event) => {
        if (localStorage.getItem('alran.notify') !== 'on' || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
        const target = event.sessionId ? `/s/${enc(event.sessionId)}` : event.runId ? `/runs/${enc(event.runId)}` : '/';
        if (!document.hidden && current.current === target) return;
        const note = new Notification(event.title, { body: event.body, icon: '/icon.svg', tag: target });
        note.onclick = () => {
          window.focus();
          navigate(target);
          note.close();
        };
      }),
    [],
  );
  useEffect(() => {
    if ('serviceWorker' in navigator) void navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  }, []);

  return (
    <div className={drawer ? 'app app--drawer' : 'app'}>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <IconButton icon="menu" label="Sessions and sections" className="topbar__menu" aria-expanded={drawer} onClick={() => setDrawer((open) => !open)} />
        <a href="/" onClick={follow} className="topbar__brand">
          <Logo working={working} />
          Alran
        </a>
        {waiting > 0 && (
          <span className="badge badge--needs-you" role="status">
            {waiting} need{waiting === 1 ? 's' : ''} you
          </span>
        )}
        <span className="topbar__space" />
        {!connected && (
          <span className="offline" role="status">
            <Icon name="offline" size={14} /> Offline. Reconnecting…
          </span>
        )}
        <IconButton icon="search" label="Search and commands (Ctrl K)" onClick={() => setPalette(true)} />
        <IconButton icon={theme === 'light' ? 'moon' : 'sun'} label={theme === 'light' ? 'Dark theme' : 'Light theme'} onClick={toggleTheme} />
      </header>
      <aside className="side">
        <Sidebar onPalette={() => setPalette(true)} />
      </aside>
      {drawer && <button type="button" className="scrim" aria-label="Close the menu" onClick={() => setDrawer(false)} />}
      <main id="main" tabIndex={-1}>
        {list.needsLogin && (
          <p className="banner banner--error" role="alert">
            Alran is not signed in. Run <code>alran login</code> in a terminal.
          </p>
        )}
        <Screen bootstrap={bootstrap} theme={theme} onTheme={toggleTheme} onSignOut={onSignOut} />
      </main>
      {palette && <Palette onClose={() => setPalette(false)} onTheme={toggleTheme} />}
      <Toasts />
    </div>
  );
}

export function App() {
  const [state, setState] = useState<{ kind: 'loading' } | { kind: 'signed-out' } | { kind: 'error'; error: string } | { kind: 'ready'; bootstrap: Bootstrap }>({ kind: 'loading' });
  const load = useCallback(() => {
    setState({ kind: 'loading' });
    api<Bootstrap>('/api/bootstrap', { timeoutMs: 60_000 })
      .then((bootstrap) => setState({ kind: 'ready', bootstrap }))
      .catch((error: ApiError) => setState(error.status === 401 ? { kind: 'signed-out' } : { kind: 'error', error: error.message }));
  }, []);
  useEffect(() => {
    whenSignedOut(() => setState({ kind: 'signed-out' }));
    load();
  }, [load]);

  if (state.kind === 'loading') return <Loading label="Starting Alran" />;
  if (state.kind === 'signed-out') return <Login onSignedIn={load} />;
  if (state.kind === 'error') return <Failure error={state.error} retry={load} />;
  return <Shell bootstrap={state.bootstrap} onSignOut={() => void post('/api/logout').then(() => setState({ kind: 'signed-out' }))} />;
}
