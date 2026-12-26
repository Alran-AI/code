import { useEffect, useMemo, useRef, useState } from 'react';

import type { SearchResult, SessionPage } from '../../../src/shared/protocol.ts';
import { enc, useResource } from '../lib/api.ts';
import { sessionList } from '../lib/live.ts';
import { navigate } from '../lib/router.ts';
import { useStore } from '../lib/store.ts';
import { Dialog } from '../ui/components.tsx';
import { Icon, type IconName } from '../ui/icons.tsx';
import { NAVIGATION } from './Sidebar.tsx';

interface Entry {
  id: string;
  label: string;
  detail?: string;
  icon: IconName;
  run: () => void;
}

const NONE: never[] = [];

export function Palette({ onClose, onTheme }: { onClose: () => void; onTheme: () => void }) {
  const [query, setQuery] = useState('');
  const [settled, setSettled] = useState('');
  const [at, setAt] = useState(0);
  const list = useRef<HTMLUListElement>(null);
  const sessions = useStore(sessionList).data ?? NONE;

  useEffect(() => {
    const timer = setTimeout(() => setSettled(query.trim()), 300);
    return () => clearTimeout(timer);
  }, [query]);
  const byTitle = useResource<SessionPage>(settled ? `/api/sessions?limit=8&q=${enc(settled)}` : undefined);
  const search = useResource<SearchResult>(settled.length >= 3 ? `/api/search?q=${enc(settled)}` : undefined);

  const entries = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matches = (text: string): boolean => !needle || text.toLowerCase().includes(needle);
    const commands: Entry[] = [
      { id: 'new', label: 'New session', icon: 'plus', run: () => navigate('/new') },
      { id: 'new-run', label: 'New Ultra run', icon: 'play', run: () => navigate('/runs?new=1') },
      ...NAVIGATION.map((item): Entry => ({ id: item.path, label: item.label, icon: item.icon, run: () => navigate(item.path) })),
      { id: 'theme', label: 'Switch light and dark', icon: 'moon', run: onTheme },
    ].filter((entry) => matches(entry.label)) as Entry[];
    // What is on hand answers at once; the server then looks through every session.
    const known = byTitle.data && settled.toLowerCase() === needle ? byTitle.data.sessions : sessions;
    const titles = known
      .filter((session) => matches(`${session.title} ${session.project} ${session.cwd}`))
      .slice(0, needle ? 8 : 5)
      .map((session): Entry => ({ id: session.id, label: session.title, detail: session.project, icon: 'chat', run: () => navigate(`/s/${enc(session.id)}`) }));
    const found = (search.data && settled.toLowerCase() === needle ? search.data.results : [])
      .filter((result) => result.hits.length)
      .map((result): Entry => ({
        id: `text-${result.sessionId}`,
        label: result.title || 'Session',
        detail: result.hits[0]!.snippet,
        icon: 'search',
        run: () => navigate(`/s/${enc(result.sessionId)}?find=${enc(settled)}`),
      }));
    return [...titles, ...found, ...commands];
  }, [query, settled, sessions, byTitle.data, search.data, onTheme]);

  const selected = Math.min(at, Math.max(0, entries.length - 1));
  useEffect(() => {
    list.current?.children[selected]?.scrollIntoView({ block: 'nearest' });
  }, [selected]);
  const choose = (entry: Entry): void => {
    onClose();
    entry.run();
  };

  return (
    <Dialog title="Search and commands" onClose={onClose} wide>
      <input
        className="palette__input"
        autoFocus
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setAt(0);
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') setAt(Math.min(selected + 1, entries.length - 1));
          else if (event.key === 'ArrowUp') setAt(Math.max(selected - 1, 0));
          else if (event.key === 'Enter' && entries[selected]) choose(entries[selected]);
          else return;
          event.preventDefault();
        }}
        placeholder="Search sessions, their text, or a command"
        aria-label="Search"
        role="combobox"
        aria-expanded="true"
        aria-controls="palette-list"
        aria-activedescendant={entries[selected] ? `p-${selected}` : undefined}
      />
      <ul className="palette__list" id="palette-list" role="listbox" ref={list}>
        {entries.map((entry, index) => (
          <li key={entry.id} id={`p-${index}`} role="option" aria-selected={index === selected} onPointerMove={() => setAt(index)} onClick={() => choose(entry)}>
            <Icon name={entry.icon} />
            <span className="palette__label">{entry.label}</span>
            {entry.detail && <span className="palette__detail">{entry.detail}</span>}
          </li>
        ))}
      </ul>
      <p className="hint" role="status">
        {search.loading && settled.length >= 3
          ? 'Searching the text of all sessions…'
          : search.error
            ? search.error
            : search.data?.truncated
              ? `Searched the ${search.data.scanned} most recent sessions.`
              : entries.length === 0
                ? 'Nothing matches.'
                : ''}
      </p>
    </Dialog>
  );
}
