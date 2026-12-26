import { useState } from 'react';

import type { AlranProcess, Bootstrap } from '../../../src/shared/protocol.ts';
import { post, useResource } from '../lib/api.ts';
import { bytes, duration, shortPath } from '../lib/format.ts';
import { Button, Dialog, Empty, Loaded, Page, toast } from '../ui/components.tsx';

export function Agents({ bootstrap }: { bootstrap: Bootstrap }) {
  const processes = useResource<AlranProcess[]>('/api/processes', 3000);
  const [stopping, setStopping] = useState<AlranProcess[]>();
  const [writing, setWriting] = useState<AlranProcess>();
  const others = processes.data?.filter((entry) => !entry.self) ?? [];
  return (
    <Page
      title="Agents"
      actions={
        others.length > 0 && (
          <Button variant="danger" icon="stop" onClick={() => setStopping(others)}>
            Stop all
          </Button>
        )
      }
    >
      <Loaded resource={processes} label="Looking for processes">
        {(list) =>
          list.length === 0 ? (
            <Empty title="No Alran processes" icon="agents" />
          ) : (
            <div className="table-scroll" tabIndex={0}>
              <table className="table table--stack">
                <thead>
                  <tr>
                    <th>Agent</th>
                    <th>Folder</th>
                    <th>Model</th>
                    <th>Current action</th>
                    <th className="num">CPU</th>
                    <th className="num">RAM</th>
                    <th className="num">Uptime</th>
                    <th>
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((entry) => (
                    <tr key={entry.pid}>
                      <td data-label="Agent">
                        <span className="badge">{entry.kind}</span> {entry.name} <small className="mono">{entry.pid}</small>
                      </td>
                      <td data-label="Folder" title={entry.cwd}>
                        {shortPath(entry.cwd, bootstrap.home)}
                      </td>
                      <td data-label="Model">{entry.model ?? '—'}</td>
                      <td data-label="Current action">{entry.action}</td>
                      <td data-label="CPU" className="num">
                        {entry.cpuPercent}%
                      </td>
                      <td data-label="RAM" className="num">
                        {bytes(entry.rssBytes)}
                      </td>
                      <td data-label="Uptime" className="num">
                        {duration(entry.uptimeSeconds * 1000)}
                      </td>
                      <td>
                        {entry.linkId && <Button onClick={() => setWriting(entry)}>Message</Button>}
                        {!entry.self && <Button onClick={() => setStopping([entry])}>Stop</Button>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
      </Loaded>
      {stopping && (
        <Dialog title={stopping.length === 1 ? 'Stop this process?' : `Stop ${stopping.length} processes?`} onClose={() => setStopping(undefined)}>
          <ul>
            {stopping.map((entry) => (
              <li key={entry.pid}>
                {entry.name} ({entry.pid}) {shortPath(entry.cwd, bootstrap.home)}
              </li>
            ))}
          </ul>
          <p className="hint">Work that is under way in them ends. Sessions and their history stay.</p>
          <div className="form__actions">
            <Button onClick={() => setStopping(undefined)}>Cancel</Button>
            <Button
              variant="danger"
              onClick={() => {
                const pids = stopping.map((entry) => entry.pid);
                setStopping(undefined);
                post<{ stopped: number[] }>('/api/processes/stop', { pids })
                  .then(({ stopped }) => {
                    toast(`Asked ${stopped.length} process${stopped.length === 1 ? '' : 'es'} to stop.`);
                    setTimeout(processes.reload, 800);
                  })
                  .catch((error: Error) => toast(error.message));
              }}
            >
              Stop
            </Button>
          </div>
        </Dialog>
      )}
      {writing && (
        <Dialog title={`Message to ${writing.name}`} onClose={() => setWriting(undefined)}>
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              const text = new FormData(event.currentTarget).get('text') as string;
              const linkId = writing.linkId;
              setWriting(undefined);
              post<{ outcome: string; reason?: string }>('/api/processes/send', { linkId, text })
                .then((result) => toast(`Message ${result.outcome}${result.reason ? `: ${result.reason}` : ''}.`))
                .catch((error: Error) => toast(error.message));
            }}
          >
            <label>
              Message (sent over Link; it is not treated as your consent)
              <textarea name="text" rows={3} required autoFocus />
            </label>
            <div className="form__actions">
              <button type="submit" className="btn btn--primary">
                Send
              </button>
            </div>
          </form>
        </Dialog>
      )}
    </Page>
  );
}
