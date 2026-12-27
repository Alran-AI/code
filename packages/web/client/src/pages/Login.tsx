import { useState } from 'react';

import { post } from '../lib/api.ts';
import { Logo } from '../ui/icons.tsx';

export function Login({ onSignedIn }: { onSignedIn: () => void }) {
  const [error, setError] = useState('');
  return (
    <main className="login">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const token = (new FormData(event.currentTarget).get('token') as string).trim();
          // The whole address printed by `alran web` works too.
          post('/api/login', { token: /token=([a-f0-9]+)/u.exec(token)?.[1] ?? token })
            .then(onSignedIn)
            .catch((failure: Error) => setError(failure.message));
        }}
      >
        <Logo size={48} />
        <h1>Sign in to Alran</h1>
        <p>
          Run <code>alran web url</code> and open the address it prints, or paste the token here.
        </p>
        <input name="token" type="password" autoComplete="current-password" aria-label="Token" placeholder="Token" required autoFocus />
        <button type="submit" className="btn btn--primary">
          Sign in
        </button>
        {error && (
          <p className="banner banner--error" role="alert">
            {error}
          </p>
        )}
      </form>
    </main>
  );
}
