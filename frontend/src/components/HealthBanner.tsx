import { useEffect, useState } from 'react';

import { api, type Health } from '../lib/api';

/**
 * Degradation banner.
 *
 * Exists because "degraded" is a real, expected operating state in this
 * architecture, not an error. An operator looking at analytics that seem stale
 * needs to know the pipeline is behind before concluding the numbers are wrong.
 */
export function HealthBanner(): JSX.Element | null {
  const [health, setHealth] = useState<Health | null>(null);

  useEffect(() => {
    const poll = (): void => {
      api
        .health()
        .then(setHealth)
        .catch(() => setHealth(null));
    };
    poll();
    const timer = setInterval(poll, 30_000);
    return () => clearInterval(timer);
  }, []);

  if (health === null || health.status === 'healthy') return null;

  return (
    <div className={`banner banner--${health.status}`} role="status">
      <strong>{health.status === 'degraded' ? 'Degraded' : 'Unhealthy'}</strong>
      {health.checks.redis === 'down' && (
        <span>
          {' '}
          Cache unavailable — redirects are still served from the database, with higher latency.
        </span>
      )}
      {health.checks.database === 'down' && (
        <span> Database unavailable — writes are failing.</span>
      )}
      {health.analyticsBuffered > 0 && (
        <span> {health.analyticsBuffered} events awaiting flush.</span>
      )}
    </div>
  );
}
