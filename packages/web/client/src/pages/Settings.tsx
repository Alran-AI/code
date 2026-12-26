import { useState } from 'react';

import type { Bootstrap } from '../../../src/shared/protocol.ts';
import { post } from '../lib/api.ts';
import { attempt, Button, Page, toast } from '../ui/components.tsx';

const supported = typeof Notification !== 'undefined';

export function Settings({ bootstrap, theme, onTheme, onSignOut }: { bootstrap: Bootstrap; theme: 'light' | 'dark'; onTheme: () => void; onSignOut: () => void }) {
  const [permission, setPermission] = useState(supported ? Notification.permission : 'denied');
  const [wanted, setWanted] = useState(localStorage.getItem('alran.notify') === 'on');
  const [ntfy, setNtfy] = useState(bootstrap.preferences.ntfyUrl ?? '');
  return (
    <Page title="Settings">
      <section className="card">
        <h2>Appearance</h2>
        <label className="toggle">
          <input type="checkbox" checked={theme === 'dark'} onChange={onTheme} /> Dark theme
        </label>
      </section>
      <section className="card">
        <h2>Notifications</h2>
        {supported ? (
          <label className="toggle">
            <input
              type="checkbox"
              checked={wanted && permission === 'granted'}
              disabled={permission === 'denied'}
              onChange={(event) =>
                attempt(async () => {
                  const on = event.target.checked;
                  if (on && Notification.permission !== 'granted') setPermission(await Notification.requestPermission());
                  localStorage.setItem('alran.notify', on ? 'on' : 'off');
                  setWanted(on);
                })
              }
            />
            Tell me in this browser when a session needs me or finishes
          </label>
        ) : (
          <p className="hint">This browser has no notifications here. They need localhost or https.</p>
        )}
        {supported && permission === 'denied' && <p className="hint">The browser blocks notifications for this address.</p>}
        <form
          className="form"
          onSubmit={(event) => {
            event.preventDefault();
            attempt(async () => {
              await post('/api/preferences', { ntfyUrl: ntfy });
              bootstrap.preferences.ntfyUrl = ntfy;
              toast(ntfy ? 'Saved. Messages go to that address.' : 'ntfy is off.');
            });
          }}
        >
          <label>
            ntfy topic address (optional; the server sends session titles there)
            <input type="url" value={ntfy} onChange={(event) => setNtfy(event.target.value)} placeholder="https://ntfy.sh/your-topic" />
          </label>
          <div className="form__actions">
            <button type="submit" className="btn">
              Save
            </button>
          </div>
        </form>
      </section>
      <section className="card">
        <h2>About</h2>
        <p>
          Alran Code {bootstrap.version}. Data in <code>{bootstrap.dataDir}</code>.
        </p>
        <p>
          <a href="/third-party-licenses.txt" target="_blank" rel="noreferrer">
            Licenses
          </a>{' '}
          ·{' '}
          <a href="/fonts-OFL.txt" target="_blank" rel="noreferrer">
            Font license
          </a>
        </p>
        <Button icon="logout" onClick={onSignOut}>
          Sign out
        </Button>
      </section>
    </Page>
  );
}
