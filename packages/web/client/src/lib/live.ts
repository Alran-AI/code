/**
 * The one connection to the server's events, and the state that follows from
 * them: the session list and the transcripts that are on screen. A transcript
 * accepts a change only when its number is the next one; otherwise it is read
 * again, so nothing is lost and nothing is applied twice.
 */
import { useEffect } from 'react';

import type { Entry, ServerEvent, SessionPage, SessionState, SessionSummary, Snapshot } from '../../../src/shared/protocol.ts';
import { api, enc } from './api.ts';
import { createStore, useStore, type Store } from './store.ts';

export const online = createStore(true);
export const sessionList = createStore<{
  data?: SessionSummary[];
  /** Of all sessions: how many there are, match the current view and are archived. */
  page?: Omit<SessionPage, 'sessions'>;
  error?: string;
  needsLogin?: boolean;
}>({});
/** How many of the newest sessions the sidebar holds; "show older" raises it. */
export const sessionLimit = createStore(150);
export const runsVersion = createStore(0);

export interface TranscriptView {
  status: 'loading' | 'ready' | 'error';
  error?: string;
  rev: number;
  cwd: string;
  entries: Entry[];
  state?: SessionState;
  summary?: SessionSummary;
}

interface Held {
  store: Store<TranscriptView>;
  users: number;
  loading: boolean;
  /** Events that arrived while the snapshot was on its way. */
  waiting: ServerEvent[];
  /** Changes received but not yet shown. */
  pending?: TranscriptView;
}

/** Streamed text arrives token by token; the screen is drawn at most this often. */
const FRAME_MS = 40;

function show(item: Held, view: TranscriptView): void {
  const scheduled = item.pending !== undefined;
  item.pending = view;
  if (scheduled) return;
  setTimeout(() => {
    const next = item.pending;
    item.pending = undefined;
    if (next) item.store.set(next);
  }, FRAME_MS);
}

const held = new Map<string, Held>();

function apply(view: TranscriptView, event: ServerEvent): TranscriptView | 'gap' {
  if (!('rev' in event) || event.rev <= view.rev) return view;
  if (event.rev !== view.rev + 1) return 'gap';
  const next = { ...view, rev: event.rev };
  if (event.type === 'state') next.state = event.state;
  else if (event.type === 'entry') {
    const at = findFromEnd(view.entries, event.entry.id);
    next.entries = view.entries.slice();
    if (at < 0) next.entries.push(event.entry);
    else next.entries[at] = event.entry;
  } else if (event.type === 'append') {
    const at = findFromEnd(view.entries, event.id);
    if (at < 0) return 'gap';
    const entry = view.entries[at]!;
    next.entries = view.entries.slice();
    next.entries[at] = { ...entry, text: ('text' in entry ? entry.text : '') + event.text } as Entry;
  } else if (event.type === 'remove') {
    next.entries = view.entries.filter((entry) => entry.id !== event.id);
  }
  return next;
}

/** Changes are almost always to the last entries. */
function findFromEnd(entries: readonly Entry[], id: string): number {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]!.id === id) return index;
  }
  return -1;
}

async function load(id: string, item: Held): Promise<void> {
  if (item.loading) return;
  item.loading = true;
  try {
    const snapshot = await api<Snapshot>(`/api/sessions/${enc(id)}`, { timeoutMs: 120_000 });
    let view: TranscriptView = {
      status: 'ready',
      rev: snapshot.rev,
      cwd: snapshot.cwd,
      entries: snapshot.entries,
      state: snapshot.state,
      summary: snapshot.summary,
    };
    let gap = false;
    for (const event of item.waiting) {
      const next = apply(view, event);
      if (next === 'gap') gap = true;
      else view = next;
    }
    item.waiting = [];
    item.loading = false;
    item.pending = undefined;
    item.store.set(view);
    if (gap) void load(id, item);
  } catch (error) {
    item.loading = false;
    item.waiting = [];
    item.store.set((old) => ({ ...old, status: 'error', error: (error as Error).message }));
  }
}

export const reloadTranscript = (id: string): void => {
  const item = held.get(id);
  if (!item) return;
  item.store.set((old) => (old.status === 'error' ? { ...old, status: 'loading' } : old));
  void load(id, item);
};

export function useTranscript(id: string): TranscriptView {
  let item = held.get(id);
  if (!item) {
    item = {
      store: createStore<TranscriptView>({ status: 'loading', rev: -1, cwd: '', entries: [] }),
      users: 0,
      loading: false,
      waiting: [],
    };
    held.set(id, item);
  }
  const current = item;
  useEffect(() => {
    current.users += 1;
    void load(id, current);
    return () => {
      current.users -= 1;
      if (current.users === 0) setTimeout(() => current.users === 0 && held.delete(id), 10_000);
    };
  }, [id, current]);
  return useStore(current.store);
}

let listRequest: Promise<void> | undefined;
let listAgain = false;

export function refreshSessions(): Promise<void> {
  if (listRequest) {
    listAgain = true;
    return listRequest;
  }
  listRequest = api<SessionPage>(`/api/sessions?limit=${sessionLimit.get()}`)
    .then(({ sessions, ...page }) => sessionList.set({ data: sessions, page }))
    .catch((error: Error & { code?: string }) =>
      sessionList.set((old) => ({ ...old, error: error.message, needsLogin: error.code === 'needs-login' })),
    )
    .finally(() => {
      listRequest = undefined;
      if (listAgain) {
        listAgain = false;
        void refreshSessions();
      }
    });
  return listRequest;
}

type Notify = Extract<ServerEvent, { type: 'notify' }>;
const notifyListeners = new Set<(event: Notify) => void>();
export function onNotify(listener: (event: Notify) => void): () => void {
  notifyListeners.add(listener);
  return () => notifyListeners.delete(listener);
}

function refetchEverything(): void {
  void refreshSessions();
  runsVersion.set((value) => value + 1);
  for (const [id, item] of held) void load(id, item);
}

function receive(event: ServerEvent): void {
  if (event.type === 'sessions') void refreshSessions();
  else if (event.type === 'runs') runsVersion.set((value) => value + 1);
  else if (event.type === 'resync') refetchEverything();
  else if (event.type === 'notify') for (const listener of notifyListeners) listener(event);
  else if ('sessionId' in event) {
    const item = held.get(event.sessionId!);
    if (!item) return;
    if (item.loading) item.waiting.push(event);
    else if (event.type === 'reset') {
      if (event.rev > (item.pending ?? item.store.get()).rev) void load(event.sessionId, item);
    } else {
      const base = item.pending ?? item.store.get();
      const next = apply(base, event);
      if (next === 'gap') void load(event.sessionId!, item);
      else if (next !== base) show(item, next);
    }
  }
}

let source: EventSource | undefined;

export function connect(): () => void {
  let retry: ReturnType<typeof setTimeout> | undefined;
  let dropped = false;
  const open = (): void => {
    source = new EventSource('/api/events');
    source.onopen = () => {
      online.set(true);
    };
    source.onmessage = (message) => receive(JSON.parse(message.data as string) as ServerEvent);
    source.onerror = () => {
      online.set(false);
      // The browser retries by itself and says what it saw last. When it gives up, start over.
      if (source?.readyState !== EventSource.CLOSED) return;
      source.close();
      dropped = true;
      retry = setTimeout(open, 2_000);
    };
    if (dropped) {
      dropped = false;
      source.addEventListener('open', refetchEverything, { once: true });
    }
  };
  open();
  return () => {
    clearTimeout(retry);
    source?.close();
  };
}
