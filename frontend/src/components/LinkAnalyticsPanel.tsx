import { useEffect, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import { api, ApiError, type Link, type LinkAnalytics } from '../lib/api';

/**
 * Analytics view (Phase 10).
 *
 * The presentation makes the data's limitations visible rather than hiding
 * them behind confident-looking numbers:
 *
 *  - Human and bot clicks are shown as SEPARATE series. Unfurlers (Slack,
 *    WhatsApp, Twitter) fetch every shared link, so a single "clicks" figure
 *    is dominated by automated traffic and leads to wrong conclusions.
 *  - Unique visitors is labelled an approximation, because the underlying
 *    visitor hash rotates by design and cannot be summed across buckets.
 *  - Rollup lag is stated, so an operator does not read a recent gap as zero
 *    traffic.
 */
export function LinkAnalyticsPanel({
  linkId,
  link,
  onBack,
}: {
  linkId: string;
  link: Link | undefined;
  onBack: () => void;
}): JSX.Element {
  const [data, setData] = useState<LinkAnalytics | null>(null);
  const [granularity, setGranularity] = useState<'hour' | 'day'>('day');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    api
      .getAnalytics(linkId, granularity)
      .then((result) => {
        /* Guard against a late response from a superseded request overwriting
           a newer one -- the classic out-of-order fetch bug. */
        if (!cancelled) setData(result);
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(caught instanceof ApiError ? caught.userMessage : 'Could not load analytics.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [linkId, granularity]);

  const chartData =
    data?.timeSeries.map((point) => ({
      label:
        granularity === 'hour'
          ? new Date(point.bucketStart).toLocaleTimeString([], { hour: '2-digit' })
          : new Date(point.bucketStart).toLocaleDateString([], { month: 'short', day: 'numeric' }),
      Human: point.humanClicks,
      Automated: point.totalClicks - point.humanClicks,
    })) ?? [];

  return (
    <section className="panel">
      <div className="panel__header">
        <div>
          <button type="button" className="button button--ghost" onClick={onBack}>
            ← Back
          </button>
          <h2>Analytics {link !== undefined && <code>{link.shortCode}</code>}</h2>
        </div>
        <div className="segmented" role="group" aria-label="Granularity">
          {(['hour', 'day'] as const).map((option) => (
            <button
              key={option}
              type="button"
              className={`segmented__option${granularity === option ? ' is-active' : ''}`}
              onClick={() => setGranularity(option)}
            >
              {option === 'hour' ? 'Hourly' : 'Daily'}
            </button>
          ))}
        </div>
      </div>

      {error !== null && (
        <p className="alert alert--error" role="alert">
          {error}
        </p>
      )}

      {loading && <p className="muted">Loading…</p>}

      {data !== null && !loading && (
        <>
          <div className="stats">
            <Stat label="Human clicks" value={data.humanClicks} emphasis />
            <Stat label="Total (incl. bots)" value={data.totalClicks} />
            <Stat label="Unique visitors" value={data.uniqueVisitors} approximate />
            <Stat
              label="Last click"
              value={data.lastClickAt === null ? '—' : new Date(data.lastClickAt).toLocaleString()}
            />
          </div>

          <p className="muted small">
            Aggregates lag live traffic by up to 60 seconds. Unique visitors is a lower bound —
            visitor identifiers rotate for privacy and cannot be summed across buckets. Raw IP
            addresses are never stored.
          </p>

          {chartData.length === 0 ? (
            <p className="muted">No clicks recorded in this window yet.</p>
          ) : (
            <div className="chart">
              <ResponsiveContainer width="100%" height={280}>
                <BarChart data={chartData}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                  <XAxis dataKey="label" tick={{ fontSize: 12 }} />
                  <YAxis allowDecimals={false} tick={{ fontSize: 12 }} />
                  <Tooltip />
                  <Legend />
                  {/* Stacked so the total is readable while the human/bot
                      split stays visible -- the split is the point. */}
                  <Bar dataKey="Human" stackId="clicks" fill="var(--accent)" />
                  <Bar dataKey="Automated" stackId="clicks" fill="var(--muted-fill)" />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}

          <div className="dimensions">
            <DimensionList
              title="Top referrers"
              items={data.topReferrers}
              empty="No referrer data"
            />
            <DimensionList title="Devices" items={data.deviceBreakdown} empty="No device data" />
            <DimensionList
              title="Countries"
              items={data.topCountries}
              empty="Geo lookup disabled"
            />
          </div>
        </>
      )}
    </section>
  );
}

function Stat({
  label,
  value,
  emphasis,
  approximate,
}: {
  label: string;
  value: number | string;
  emphasis?: boolean;
  approximate?: boolean;
}): JSX.Element {
  return (
    <div className={`stat${emphasis === true ? ' stat--emphasis' : ''}`}>
      <span className="stat__label">
        {label}
        {approximate === true && (
          <abbr title="Approximate: visitor identifiers rotate by design"> ≈</abbr>
        )}
      </span>
      <span className="stat__value">
        {typeof value === 'number' ? value.toLocaleString() : value}
      </span>
    </div>
  );
}

function DimensionList({
  title,
  items,
  empty,
}: {
  title: string;
  items: { value: string; count: number }[];
  empty: string;
}): JSX.Element {
  return (
    <div className="dimension">
      <h3>{title}</h3>
      {items.length === 0 ? (
        <p className="muted small">{empty}</p>
      ) : (
        <ul className="dimension__list">
          {items.map((item) => (
            <li key={item.value}>
              <span className="truncate" title={item.value}>
                {item.value}
              </span>
              <span className="dimension__count">{item.count.toLocaleString()}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
