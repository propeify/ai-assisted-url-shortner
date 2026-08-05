import { useEffect, useState } from 'react';

import { api, apiKeyStore, ApiError } from '../lib/api';

/**
 * API-key entry.
 *
 * The key is validated by making a real authenticated call before it is
 * stored, so an invalid key fails here rather than on every subsequent action.
 */
export function SignIn({ onAuthenticated }: { onAuthenticated: () => void }): JSX.Element {
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [backendUp, setBackendUp] = useState<boolean | null>(null);

  /* Probe the unauthenticated health endpoint so "wrong key" and "backend is
     down" are distinguishable before the user starts guessing. */
  useEffect(() => {
    api
      .health()
      .then(() => setBackendUp(true))
      .catch(() => setBackendUp(false));
  }, []);

  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    apiKeyStore.set(key.trim());

    try {
      await api.listLinks({ limit: 1 });
      onAuthenticated();
    } catch (caught) {
      apiKeyStore.clear();
      setError(caught instanceof ApiError ? caught.userMessage : 'Could not reach the API.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="signin">
      <form className="signin__card" onSubmit={(e) => void submit(e)}>
        <h1>URL Shortener</h1>
        <p className="signin__hint">Enter an API key to continue.</p>

        {backendUp === false && (
          <p className="alert alert--error" role="alert">
            The API is not reachable. Start the backend before signing in.
          </p>
        )}

        <label className="label" htmlFor="apiKey">
          API key
        </label>
        <input
          id="apiKey"
          className="input"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="usk_…"
          value={key}
          onChange={(e) => setKey(e.target.value)}
          required
        />

        {error !== null && (
          <p className="alert alert--error" role="alert">
            {error}
          </p>
        )}

        <button
          className="button button--primary"
          type="submit"
          disabled={busy || key.trim() === ''}
        >
          {busy ? 'Checking…' : 'Continue'}
        </button>

        <p className="signin__note">
          Stored in this tab only (sessionStorage) and cleared when the tab closes.
        </p>
      </form>
    </div>
  );
}
