import { useCallback, useEffect, useState } from 'react';

import { CreateLinkForm } from './components/CreateLinkForm';
import { HealthBanner } from './components/HealthBanner';
import { LinkAnalyticsPanel } from './components/LinkAnalyticsPanel';
import { LinkTable } from './components/LinkTable';
import { SignIn } from './components/SignIn';
import { api, apiKeyStore, ApiError, type Link } from './lib/api';

/**
 * Admin console (Phases 3 and 10).
 *
 * ROUTING IS HAND-ROLLED, and that is a deliberate decision rather than a
 * shortcut. `react-router` currently carries fourteen published advisories,
 * and at the time of writing there is no version free of all of them: every
 * release below 7.18 has multiple high-severity issues, and 7.18.x falls
 * inside the RSC CSRF advisory range. For three views selected by a hash
 * fragment, that is an indefensible amount of attack surface and transitive
 * code to accept. The forty lines below replace it and take the workspace to
 * zero advisories.
 *
 * Revisit if this console ever grows nested routes, loaders, or data
 * revalidation -- at that point a router earns its place.
 */

type View = { name: 'links' } | { name: 'analytics'; linkId: string };

function parseHash(): View {
  const hash = window.location.hash.replace(/^#\/?/, '');
  const [section, id] = hash.split('/');
  if (section === 'analytics' && id !== undefined && id !== '') {
    return { name: 'analytics', linkId: id };
  }
  return { name: 'links' };
}

export function App(): JSX.Element {
  const [authenticated, setAuthenticated] = useState(() => apiKeyStore.get() !== null);
  const [view, setView] = useState<View>(parseHash);
  const [links, setLinks] = useState<Link[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onHashChange = (): void => setView(parseHash());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const loadLinks = useCallback(
    async (cursor?: string): Promise<void> => {
      setLoading(true);
      setError(null);
      try {
        const page = await api.listLinks({
          ...(cursor === undefined ? {} : { cursor }),
          ...(search === '' ? {} : { search }),
          limit: 20,
        });
        /* Append when paginating, replace on a fresh query -- otherwise
           "load more" silently discards everything already on screen. */
        setLinks((previous) => (cursor === undefined ? page.items : [...previous, ...page.items]));
        setNextCursor(page.nextCursor);
      } catch (caught) {
        if (caught instanceof ApiError && caught.status === 401) {
          /* The key was revoked or expired mid-session. Drop it rather than
             leaving the user clicking a dead console. */
          apiKeyStore.clear();
          setAuthenticated(false);
          return;
        }
        setError(caught instanceof ApiError ? caught.userMessage : 'Failed to load links.');
      } finally {
        setLoading(false);
      }
    },
    [search],
  );

  useEffect(() => {
    if (authenticated && view.name === 'links') void loadLinks();
  }, [authenticated, view.name, loadLinks]);

  const handleSignOut = (): void => {
    apiKeyStore.clear();
    setAuthenticated(false);
    setLinks([]);
  };

  if (!authenticated) {
    return <SignIn onAuthenticated={() => setAuthenticated(true)} />;
  }

  return (
    <div className="app">
      <header className="app__header">
        <h1>
          <a href="#/" className="app__brand">
            URL Shortener
          </a>
          <span className="app__subtitle">Admin console</span>
        </h1>
        <button type="button" className="button button--ghost" onClick={handleSignOut}>
          Sign out
        </button>
      </header>

      {/* Surfaces degraded mode. An operator seeing stale analytics needs to
          know the pipeline is behind before they conclude the data is wrong. */}
      <HealthBanner />

      <main className="app__main">
        {view.name === 'analytics' ? (
          <LinkAnalyticsPanel
            linkId={view.linkId}
            link={links.find((l) => l.id === view.linkId)}
            onBack={() => {
              window.location.hash = '#/';
            }}
          />
        ) : (
          <>
            <CreateLinkForm onCreated={(link) => setLinks((previous) => [link, ...previous])} />

            <section className="panel">
              <div className="panel__header">
                <h2>Links</h2>
                <input
                  type="search"
                  className="input"
                  placeholder="Search destinations"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  aria-label="Search destinations"
                />
              </div>

              {error !== null && (
                <p className="alert alert--error" role="alert">
                  {error}
                </p>
              )}

              <LinkTable
                links={links}
                loading={loading}
                onDeleted={(id) => setLinks((previous) => previous.filter((l) => l.id !== id))}
              />

              {nextCursor !== null && (
                <button
                  type="button"
                  className="button"
                  disabled={loading}
                  onClick={() => void loadLinks(nextCursor)}
                >
                  {loading ? 'Loading…' : 'Load more'}
                </button>
              )}
            </section>
          </>
        )}
      </main>
    </div>
  );
}
