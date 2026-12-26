import { useEffect, useMemo, useRef, useState } from 'react';

import type { Catalog, Entry, PromptBody, SessionState, SubAgent, TextEntry } from '../../../src/shared/protocol.ts';
import { del, enc, post, useResource } from '../lib/api.ts';
import { baseName, count, duration, money } from '../lib/format.ts';
import { refreshSessions, reloadTranscript, sessionList, useTranscript } from '../lib/live.ts';
import { follow, navigate, useLocation } from '../lib/router.ts';
import { useStore } from '../lib/store.ts';
import { attempt, Button, Dialog, Elapsed, Empty, Failure, IconButton, Loading, StatusDot } from '../ui/components.tsx';
import { Composer } from './Composer.tsx';
import { Permission, Question } from './Requests.tsx';
import { Transcript, type EntryActions } from './Transcript.tsx';

export function exportMarkdown(title: string, entries: readonly Entry[]): string {
  const parts = entries.flatMap((entry): string[] => {
    if (entry.kind === 'user') return [`## You\n\n${entry.text}`];
    if (entry.kind === 'assistant') return [`## Alran\n\n${entry.text}`];
    if (entry.kind === 'plan') return [`## Plan\n\n${entry.markdown}`];
    if (entry.kind === 'tool') {
      const input = typeof entry.input === 'string' ? entry.input : JSON.stringify(entry.input ?? {}, null, 2);
      return [`### ${entry.name} (${entry.status}${entry.exitCode === undefined ? '' : `, exit ${entry.exitCode}`})\n\n\`\`\`\n${input}\n\`\`\`${entry.output ? `\n\n\`\`\`\n${entry.output}\n\`\`\`` : ''}`];
    }
    return [];
  });
  return `# ${title}\n\n${parts.join('\n\n')}\n`;
}

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Model, effort, mode and permission of a session, as ACP offers them. */
export function SessionControls({ id, state }: { id: string; state: SessionState }) {
  const set = (path: string, body: object): void => attempt(() => post(`/api/sessions/${enc(id)}/${path}`, body));
  return (
    <>
      {state.config.map((option) => (
        <select
          key={option.id}
          value={option.value}
          aria-label={option.id === 'permissionMode' ? 'Permission mode (applies to every web session)' : option.name}
          title={option.id === 'permissionMode' ? 'Permission mode: applies to every session of the web' : option.name}
          className={`select--${option.id}`}
          onChange={(event) => set('config', { configId: option.id, value: event.target.value })}
        >
          {option.options.map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.name}
            </option>
          ))}
        </select>
      ))}
      {state.modes.available.length > 1 && (
        <select value={state.modes.current} aria-label="Mode" title="Mode" onChange={(event) => set('mode', { modeId: event.target.value })}>
          {state.modes.available.map((mode) => (
            <option key={mode.id} value={mode.id}>
              {mode.name}
            </option>
          ))}
        </select>
      )}
    </>
  );
}

function Agents({ agents, onStop }: { agents: SubAgent[]; onStop: () => void }) {
  const active = agents.some((agent) => agent.status === 'running' || agent.status === 'queued');
  return (
    <section className="panel" aria-label="Subagents">
      <header>
        <h3>Subagents</h3>
        {active && (
          <Button variant="ghost" icon="stop" onClick={onStop}>
            Stop all
          </Button>
        )}
      </header>
      <ul>
        {agents.map((agent) => (
          <li key={agent.sessionId} className="agentrow">
            <StatusDot status={agent.status === 'running' ? 'running' : /fail|error/u.test(agent.status) ? 'failed' : agent.status === 'queued' ? 'idle' : 'done'} />
            <strong>{agent.name}</strong>
            <span className="agentrow__task">{agent.error ?? agent.task}</span>
            <span className="agentrow__meta">
              {agent.status}
              {agent.startedAt && (agent.status === 'running' ? <> · <Elapsed since={agent.startedAt} render={duration} /></> : agent.updatedAt ? ` · ${duration(agent.updatedAt - agent.startedAt)}` : '')}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function RetryDialog({ sessionId, cwd, entries, entry, onClose }: { sessionId: string; cwd: string; entries: Entry[]; entry: TextEntry; onClose: () => void }) {
  const catalog = useResource<Catalog>(`/api/catalog?cwd=${enc(cwd)}`);
  const [busy, setBusy] = useState(false);
  const retry = async (model: string): Promise<void> => {
    setBusy(true);
    const at = entries.indexOf(entry);
    // The conversation up to the answer before this message, in a session of its own.
    const previous = entries.slice(0, at).findLast((item) => item.kind === 'assistant' && item.messageId);
    const prompt: PromptBody = { text: entry.text };
    let next: string;
    if (previous && previous.kind === 'assistant') {
      next = (await post<{ sessionId: string }>(`/api/sessions/${enc(sessionId)}/fork`, { messageId: previous.messageId })).sessionId;
      await post(`/api/sessions/${enc(next)}/config`, { configId: 'model', value: model });
      await post(`/api/sessions/${enc(next)}/prompt`, prompt);
    } else {
      next = (await post<{ sessionId: string }>('/api/sessions', { cwd, model, prompt })).sessionId;
    }
    await refreshSessions();
    onClose();
    navigate(`/s/${enc(next)}`);
  };
  return (
    <Dialog title="Retry with another model" onClose={onClose}>
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          const model = new FormData(event.currentTarget).get('model') as string;
          retry(model).catch((error: Error) => {
            setBusy(false);
            attempt(() => Promise.reject(error));
          });
        }}
      >
        <p className="hint">The original stays as it is. The retry is a new session.</p>
        {!catalog.data && !catalog.error && <Loading label="Loading models" />}
        {catalog.error && <Failure error={catalog.error} retry={catalog.reload} />}
        {catalog.data && (
          <>
            <label>
              Model
              <select name="model">
                {catalog.data.models.map((model) => (
                  <option key={model.value} value={model.value}>
                    {model.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="form__actions">
              <button type="submit" className="btn btn--primary" disabled={busy}>
                {busy ? 'Starting…' : 'Retry'}
              </button>
            </div>
          </>
        )}
      </form>
    </Dialog>
  );
}

export function ChatView({ id, compact }: { id: string; compact?: boolean }) {
  const view = useTranscript(id);
  const listed = useStore(sessionList).data?.find((item) => item.id === id);
  // An old session is not in the list sent to the browser; its own answer describes it.
  const session = listed ?? view.summary;
  const title = session?.title ?? 'Session';
  const { query } = useLocation();
  const [retrying, setRetrying] = useState<TextEntry>();
  const state = view.state;

  useEffect(() => {
    if (!compact) document.title = `${title} · Alran`;
  }, [title, compact]);
  // A session that another process is working on is followed by reading it again.
  const external = session?.external;
  useEffect(() => {
    if (!external) return;
    const timer = setInterval(() => !document.hidden && reloadTranscript(id), 4000);
    return () => {
      clearInterval(timer);
      reloadTranscript(id);
    };
  }, [external, id]);

  const actions = useRef<EntryActions>({
    fork: (entry) =>
      attempt(async () => {
        if (entry.kind !== 'assistant') return;
        const { sessionId } = await post<{ sessionId: string }>(`/api/sessions/${enc(id)}/fork`, { messageId: entry.messageId });
        await refreshSessions();
        navigate(`/s/${enc(sessionId)}`);
      }),
    retry: (entry) => entry.kind === 'user' && setRetrying(entry as TextEntry),
  }).current;
  const noActions = useMemo<EntryActions>(() => ({}), []);

  const context = state?.context;
  const send = (body: PromptBody): Promise<unknown> => post(`/api/sessions/${enc(id)}/prompt`, body);
  const stop = (): void => attempt(() => post(`/api/sessions/${enc(id)}/cancel`));

  return (
    <div className={compact ? 'chat chat--compact' : 'chat'}>
      {!compact && (
        <header className="chat__head">
          <div>
            <h1>{title}</h1>
            <p>
              {view.cwd && (
                <a href={`/git?cwd=${enc(view.cwd)}`} onClick={follow} title={view.cwd}>
                  {baseName(view.cwd)}
                </a>
              )}
              {context && (
                <span className="meter" title={`${context.used} of ${context.size} tokens in context`}>
                  <span className="meter__bar" role="meter" aria-label="Context used" aria-valuemin={0} aria-valuemax={context.size} aria-valuenow={context.used}>
                    <span style={{ width: `${Math.min(100, (context.used / context.size) * 100)}%` }} />
                  </span>
                  {count(context.used)} / {count(context.size)}
                  {context.costUsd ? ` · ${money(context.costUsd)}` : ''}
                </span>
              )}
              {state?.tokensPerSecond !== undefined && <span>{Math.round(state.tokensPerSecond)} tok/s</span>}
            </p>
          </div>
          <IconButton icon="download" label="Export as Markdown" onClick={() => download(`${title.replaceAll(/[^\w-]+/gu, '-').slice(0, 60) || 'session'}.md`, exportMarkdown(title, view.entries))} />
        </header>
      )}
      {view.status === 'loading' && <Loading label="Loading the conversation" />}
      {view.status === 'error' && <Failure error={view.error ?? 'The session cannot be opened.'} retry={() => reloadTranscript(id)} />}
      {view.status === 'ready' && state && (
        <>
          {view.entries.length === 0 ? (
            <Empty title="No messages yet" icon="chat">
              <p>Write the first one below.</p>
            </Empty>
          ) : (
            <Transcript key={id} entries={view.entries} running={state.running} actions={compact ? noActions : actions} {...(query.get('find') && !compact ? { find: query.get('find')! } : {})} {...(compact ? { compact } : {})} />
          )}
          <div className="chat__dock">
            {!compact && state.agents.length > 0 && <Agents agents={state.agents} onStop={() => attempt(() => post(`/api/sessions/${enc(id)}/stop-agents`))} />}
            {!compact && state.todos.length > 0 && state.todos.some((todo) => todo.status !== 'completed') && (
              <details className="panel" open>
                <summary>
                  Todo · {state.todos.filter((todo) => todo.status === 'completed').length} of {state.todos.length} done
                </summary>
                <ul className="todos">
                  {state.todos.map((todo, index) => (
                    <li key={index} className={`todo todo--${todo.status}`}>
                      <input type="checkbox" checked={todo.status === 'completed'} readOnly tabIndex={-1} aria-label={todo.status.replace('_', ' ')} />
                      {todo.content}
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {state.permissions.map((request) => <Permission key={request.id} request={request} />)}
            {state.questions.map((request) => <Question key={request.id} request={request} />)}
            {state.queue.length > 0 && (
              <ul className="queue" aria-label="Queued messages">
                {state.queue.map((item) => (
                  <li key={item.id}>
                    <span>Queued: {item.text}</span>
                    <IconButton icon="close" label="Remove from the queue" size={12} onClick={() => attempt(() => del(`/api/sessions/${enc(id)}/queue/${enc(item.id)}`))} />
                  </li>
                ))}
              </ul>
            )}
            {state.running && (
              <p className="working" role="status">
                <span className="spinner spinner--small" aria-hidden="true" />
                {session?.external ? 'Working in another window' : state.permissions.length || state.questions.length ? 'Waiting for you' : 'Working'}
              </p>
            )}
            <Composer
              key={id}
              draftKey={id}
              cwd={view.cwd}
              commands={state.commands}
              running={state.running}
              steerable={state.steerable}
              {...(external && !state.steerable ? { disabled: 'This session is working in another window.' } : {})}
              onSend={send}
              onStop={stop}
              {...(compact ? {} : { autoFocus: true, footer: <SessionControls id={id} state={state} /> })}
            />
          </div>
        </>
      )}
      {retrying && <RetryDialog sessionId={id} cwd={view.cwd} entries={view.entries} entry={retrying} onClose={() => setRetrying(undefined)} />}
    </div>
  );
}
