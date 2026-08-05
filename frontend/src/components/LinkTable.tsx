import { useState } from 'react';

import { api, ApiError, type Link } from '../lib/api';

export function LinkTable({
  links,
  loading,
  onDeleted,
}: {
  links: Link[];
  loading: boolean;
  onDeleted: (id: string) => void;
}): JSX.Element {
  const [deleting, setDeleting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const remove = async (link: Link): Promise<void> => {
    /* Deletion is the abuse-takedown path and is irreversible. A confirmation
       step is warranted even in an operator tool. */
    if (!window.confirm(`Delete ${link.shortCode}? The link will stop working immediately.`))
      return;

    setDeleting(link.id);
    setError(null);
    try {
      await api.deleteLink(link.id);
      onDeleted(link.id);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.userMessage : 'Delete failed.');
    } finally {
      setDeleting(null);
    }
  };

  if (loading && links.length === 0) return <p className="muted">Loading…</p>;
  if (links.length === 0) return <p className="muted">No links yet.</p>;

  return (
    <>
      {error !== null && (
        <p className="alert alert--error" role="alert">
          {error}
        </p>
      )}
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Short code</th>
              <th scope="col">Destination</th>
              <th scope="col">Status</th>
              <th scope="col">Created</th>
              <th scope="col">Expires</th>
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {links.map((link) => (
              <tr key={link.id}>
                <td>
                  <a href={link.shortUrl} target="_blank" rel="noreferrer noopener">
                    {link.shortCode}
                  </a>
                  {link.isCustomAlias && <span className="tag">alias</span>}
                </td>
                {/* title, not a tooltip library: destinations are frequently
                    longer than the column and truncation must stay inspectable. */}
                <td className="truncate" title={link.destinationUrl}>
                  {link.destinationUrl}
                </td>
                <td>
                  <span className={`status status--${link.status}`}>{link.status}</span>
                </td>
                <td>{new Date(link.createdAt).toLocaleDateString()}</td>
                <td>
                  {link.expiresAt === null ? '—' : new Date(link.expiresAt).toLocaleDateString()}
                </td>
                <td className="table__actions">
                  <a className="button button--small" href={`#/analytics/${link.id}`}>
                    Analytics
                  </a>
                  <button
                    type="button"
                    className="button button--small button--danger"
                    disabled={deleting === link.id || link.status === 'deleted'}
                    onClick={() => void remove(link)}
                  >
                    {deleting === link.id ? '…' : 'Delete'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
