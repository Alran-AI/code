import { useEffect, useState } from 'react';

import type { Bootstrap, Catalog, PromptBody } from '../../../src/shared/protocol.ts';
import { enc, post, useResource } from '../lib/api.ts';
import { shortPath } from '../lib/format.ts';
import { refreshSessions } from '../lib/live.ts';
import { navigate, useLocation } from '../lib/router.ts';
import { Button, Dialog, Failure, Loading } from '../ui/components.tsx';
import { Icon, Logo } from '../ui/icons.tsx';
import { Composer } from './Composer.tsx';

interface Folders {
  path: string;
  parent: string;
  folders: string[];
}

export function FolderPicker({ start, onPick, onClose }: { start: string; onPick: (path: string) => void; onClose: () => void }) {
  const [at, setAt] = useState(start);
  const folders = useResource<Folders>(`/api/folders?path=${enc(at)}`);
  return (
    <Dialog title="Choose a folder" onClose={onClose}>
      {!folders.data && !folders.error && <Loading />}
      {folders.error && <Failure error={folders.error} retry={() => setAt('~/')} />}
      {folders.data && (
        <>
          <p className="mono">{folders.data.path}</p>
          <ul className="folders">
            <li>
              <button type="button" onClick={() => setAt(folders.data!.parent)}>
                <Icon name="folder" /> ..
              </button>
            </li>
            {folders.data.folders.map((name) => (
              <li key={name}>
                <button type="button" onClick={() => setAt(`${folders.data!.path.replace(/\/$/u, '')}/${name}`)}>
                  <Icon name="folder" /> {name}
                </button>
              </li>
            ))}
          </ul>
          <div className="form__actions">
            <Button variant="primary" onClick={() => onPick(folders.data!.path)}>
              Use this folder
            </Button>
          </div>
        </>
      )}
    </Dialog>
  );
}

export function FolderField({ bootstrap, value, onChange }: { bootstrap: Bootstrap; value: string; onChange: (value: string) => void }) {
  const [picking, setPicking] = useState(false);
  return (
    <div className="folderfield">
      <Icon name="folder" />
      <input list="known-folders" value={value} onChange={(event) => onChange(event.target.value)} aria-label="Folder" placeholder="Folder" spellCheck={false} />
      <datalist id="known-folders">
        {bootstrap.projects.map((project) => (
          <option key={project} value={project}>
            {shortPath(project, bootstrap.home)}
          </option>
        ))}
      </datalist>
      <Button onClick={() => setPicking(true)}>Browse</Button>
      {picking && (
        <FolderPicker
          start={value || bootstrap.home}
          onClose={() => setPicking(false)}
          onPick={(path) => {
            onChange(path);
            setPicking(false);
          }}
        />
      )}
    </div>
  );
}

const remembered = (): string => localStorage.getItem('alran.folder') ?? '';

export function NewSession({ bootstrap, empty }: { bootstrap: Bootstrap; empty?: boolean }) {
  const { query } = useLocation();
  const [cwd, setCwd] = useState(() => query.get('cwd') || remembered() || bootstrap.projects.at(-1) || bootstrap.home);
  const [settled, setSettled] = useState(cwd);
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [permission, setPermission] = useState('');
  const [plan, setPlan] = useState(false);
  const catalog = useResource<Catalog>(`/api/catalog?cwd=${enc(settled)}`);

  useEffect(() => {
    document.title = 'New session · Alran';
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(cwd), 500);
    return () => clearTimeout(timer);
  }, [cwd]);

  const chosen = catalog.data?.models.find((item) => (model ? item.value === model : item.selected));
  const start = async (prompt: PromptBody): Promise<void> => {
    const { sessionId } = await post<{ sessionId: string }>('/api/sessions', {
      cwd,
      prompt,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(permission ? { permissionMode: permission } : {}),
      ...(plan ? { plan: true } : {}),
    });
    localStorage.setItem('alran.folder', cwd);
    await refreshSessions();
    navigate(`/s/${enc(sessionId)}`);
  };

  return (
    <div className="start">
      <div className="start__inner">
        <Logo size={48} />
        <h1>{empty ? 'No sessions yet' : 'What should Alran do?'}</h1>
        {empty && (
          <p className="start__sub">
            Start one here, or run <code>alran</code> in a terminal. It shows up here.
          </p>
        )}
        <FolderField bootstrap={bootstrap} value={cwd} onChange={setCwd} />
        <Composer
          draftKey="new"
          cwd={settled}
          autoFocus
          {...(query.get('prompt') ? { initial: query.get('prompt')! } : {})}
          onSend={start}
          footer={
            catalog.data ? (
              <>
                <select
                  value={model || chosen?.value || ''}
                  onChange={(event) => {
                    setModel(event.target.value);
                    setEffort('');
                  }}
                  aria-label="Model"
                  className="select--model"
                >
                  {!chosen && <option value="">Default model</option>}
                  {catalog.data.models.map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.name}
                    </option>
                  ))}
                </select>
                {Boolean(chosen?.efforts.length) && (
                  <select value={effort} onChange={(event) => setEffort(event.target.value)} aria-label="Thinking effort">
                    <option value="">Default effort</option>
                    {chosen!.efforts.map((value) => (
                      <option key={value} value={value}>
                        {value[0]!.toUpperCase() + value.slice(1)}
                      </option>
                    ))}
                  </select>
                )}
                <select value={permission || catalog.data.permissionMode || ''} onChange={(event) => setPermission(event.target.value)} aria-label="Permission mode (applies to every web session)" title="Permission mode: applies to every session of the web">
                  <option value="default">Ask</option>
                  <option value="auto">Auto</option>
                  <option value="bypassPermissions">Full access</option>
                </select>
                {catalog.data.planModeAvailable && (
                  <label className="toggle">
                    <input type="checkbox" checked={plan} onChange={(event) => setPlan(event.target.checked)} /> Plan first
                  </label>
                )}
              </>
            ) : catalog.error ? (
              <button type="button" className="linkbtn" onClick={catalog.reload}>
                Models did not load. Try again
              </button>
            ) : (
              <span className="hint">Loading models…</span>
            )
          }
        />
      </div>
    </div>
  );
}
