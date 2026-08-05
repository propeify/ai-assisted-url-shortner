import { useState } from 'react';

import { api, ApiError, type Link } from '../lib/api';

export function CreateLinkForm({ onCreated }: { onCreated: (link: Link) => void }): JSX.Element {
  const [url, setUrl] = useState('');
  const [alias, setAlias] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<Link | null>(null);

  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setCreated(null);

    try {
      const link = await api.createLink({
        url: url.trim(),
        ...(alias.trim() === '' ? {} : { alias: alias.trim() }),
        ...(expiresAt === '' ? {} : { expiresAt: new Date(expiresAt).toISOString() }),
      });
      setCreated(link);
      onCreated(link);
      setUrl('');
      setAlias('');
      setExpiresAt('');
    } catch (caught) {
      /* userMessage distinguishes "blocked as unsafe" from "alias taken" by
         problem code, which is the difference between a user error the
         operator can fix and a security control doing its job. */
      setError(caught instanceof ApiError ? caught.userMessage : 'Could not create the link.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel">
      <h2>Create a link</h2>

      <form className="form" onSubmit={(e) => void submit(e)}>
        <div className="form__row">
          <label className="label" htmlFor="url">
            Destination URL
          </label>
          <input
            id="url"
            className="input"
            type="url"
            required
            maxLength={2048}
            placeholder="https://example.com/a-long-path"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
          <p className="form__hint">
            Must be http or https. Private, loopback and cloud-metadata addresses are rejected.
          </p>
        </div>

        <div className="form__grid">
          <div className="form__row">
            <label className="label" htmlFor="alias">
              Custom alias (optional)
            </label>
            <input
              id="alias"
              className="input"
              type="text"
              minLength={4}
              maxLength={32}
              pattern="[A-Za-z0-9_-]+"
              placeholder="summer-sale"
              value={alias}
              onChange={(e) => setAlias(e.target.value)}
            />
          </div>

          <div className="form__row">
            <label className="label" htmlFor="expiresAt">
              Expires (optional)
            </label>
            <input
              id="expiresAt"
              className="input"
              type="datetime-local"
              value={expiresAt}
              onChange={(e) => setExpiresAt(e.target.value)}
            />
          </div>
        </div>

        {error !== null && (
          <p className="alert alert--error" role="alert">
            {error}
          </p>
        )}

        {created !== null && (
          <p className="alert alert--success" role="status">
            Created{' '}
            <a href={created.shortUrl} target="_blank" rel="noreferrer noopener">
              {created.shortUrl}
            </a>
          </p>
        )}

        <button className="button button--primary" type="submit" disabled={busy}>
          {busy ? 'Creating…' : 'Create link'}
        </button>
      </form>
    </section>
  );
}
