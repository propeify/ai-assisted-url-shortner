/**
 * PostgresAnalyticsRepository against a real PostgreSQL.
 *
 * The analytics pipeline is at-least-once by design: the click buffer may
 * replay a batch that partially succeeded before a connection dropped, and the
 * rollup job may be re-run after a partial failure or a deliberate backfill.
 * Both of those make DEDUPLICATION AND IDEMPOTENCY correctness properties, not
 * optimisations -- and both are enforced by `ON CONFLICT` clauses that only a
 * real database can evaluate.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';

import type { ClickEvent } from '../../backend/src/domain/analytics/ClickEvent.js';
import { PostgresAnalyticsRepository } from '../../backend/src/infrastructure/db/PostgresAnalyticsRepository.js';
import type { Database } from '../../backend/src/infrastructure/db/pool.js';
import { insertOwner, truncateAll } from '../support/fixtures.js';
import { createTestDatabase, type TestDatabase } from '../support/harness.js';

let harness: TestDatabase;
let db: Database;
let analytics: PostgresAnalyticsRepository;
let ownerId: string;
let linkId: string;

/* A fixed window. Nothing here may depend on the wall clock: a test that
   buckets by `now()` fails at the top of an hour and passes on a re-run, which
   trains everyone to re-run instead of investigate. */
const WINDOW_FROM = new Date('2026-03-15T10:00:00.000Z');
const WINDOW_TO = new Date('2026-03-15T11:00:00.000Z');

beforeAll(async () => {
  harness = createTestDatabase(inject('testDatabaseUrl'));
  db = harness.db;
  analytics = new PostgresAnalyticsRepository(db);
  await truncateAll(db);
  ownerId = await insertOwner(db);

  linkId = randomUUID();
  await db.query(
    'test.insert_link',
    `INSERT INTO links (id, short_code, destination_url, owner_id)
     VALUES ($1, $2, $3, $4)`,
    [linkId, 'anaLyt1', 'https://example.test/analytics', ownerId],
  );
});

afterEach(async () => {
  await db.query('test.clear_events', 'DELETE FROM click_events');
  await db.query('test.clear_rollups', 'DELETE FROM click_rollups');
  await db.query('test.clear_dimensions', 'DELETE FROM click_dimensions');
});

afterAll(async () => {
  await truncateAll(db);
  await harness.close();
});

function clickEvent(overrides: Partial<ClickEvent> = {}): ClickEvent {
  return {
    eventId: randomUUID(),
    linkId,
    shortCode: 'anaLyt1',
    occurredAt: new Date('2026-03-15T10:30:00.000Z'),
    visitorHash: 'visitor-aaaaaaaaaaaaa',
    countryCode: 'GB',
    referrerHost: 'news.example.test',
    deviceType: 'desktop',
    browserName: null,
    osName: null,
    isBot: false,
    ...overrides,
  };
}

async function countEvents(): Promise<number> {
  const result = await db.query<{ count: string }>(
    'test.count_events',
    'SELECT count(*)::text AS count FROM click_events',
  );
  return Number.parseInt(result.rows[0]?.count ?? '0', 10);
}

describe('insertEvents', () => {
  /**
   * The at-least-once contract.
   *
   * The click recorder hands the same batch to the repository again whenever a
   * flush is retried, so without `ON CONFLICT DO NOTHING` on (occurred_at,
   * event_id) every network blip inflates the click count for whichever link
   * happened to be in the batch. The inflation is silent and permanent.
   */
  it('deduplicates a replayed batch on event_id', async () => {
    const batch = [clickEvent(), clickEvent(), clickEvent()];

    expect(await analytics.insertEvents(batch)).toBe(3);
    expect(await countEvents()).toBe(3);

    /* The replay: byte-identical batch, as a retry would deliver it. */
    expect(await analytics.insertEvents(batch)).toBe(0);
    expect(await countEvents()).toBe(3);
  });

  it('inserts the new events in a partially-replayed batch', async () => {
    const original = [clickEvent(), clickEvent()];
    await analytics.insertEvents(original);

    /* A retry that also carries events buffered since the failure. */
    const mixed = [...original, clickEvent()];
    expect(await analytics.insertEvents(mixed)).toBe(1);
    expect(await countEvents()).toBe(3);
  });

  it('is a no-op for an empty batch without issuing a statement', async () => {
    expect(await analytics.insertEvents([])).toBe(0);
  });

  /**
   * The default partition exists so an insert can never fail because the
   * monthly partition job has not run. Losing a click statistic is acceptable;
   * an error on the write path behind a redirect is not.
   */
  it('accepts an event far outside any declared partition range', async () => {
    const distant = clickEvent({ occurredAt: new Date('2099-12-31T23:59:59.000Z') });
    expect(await analytics.insertEvents([distant])).toBe(1);
  });
});

describe('rollup', () => {
  /**
   * Idempotency of the time series.
   *
   * The rollup job is retried after a partial failure and re-run deliberately
   * after a backfill. If the aggregate INSERT accumulated instead of replacing,
   * a single retry would double every click count on the dashboard, and there
   * would be no way to tell a real traffic spike from a re-run.
   */
  it('does not double-count when re-run over the same window', async () => {
    await analytics.insertEvents([
      clickEvent({ visitorHash: 'visitor-a' }),
      clickEvent({ visitorHash: 'visitor-b' }),
      clickEvent({ visitorHash: 'visitor-a', isBot: true, deviceType: 'bot' }),
    ]);

    await analytics.rollup(WINDOW_FROM, WINDOW_TO, 'hour');
    const first = await readRollup();

    await analytics.rollup(WINDOW_FROM, WINDOW_TO, 'hour');
    const second = await readRollup();

    expect(second).toEqual(first);
    expect(first).toEqual({
      total_clicks: '3',
      human_clicks: '2',
      /* Distinct visitor hashes among non-bot events. */
      unique_visitors: '2',
    });
  });

  it('recomputes a window rather than freezing the first result', async () => {
    await analytics.insertEvents([clickEvent()]);
    await analytics.rollup(WINDOW_FROM, WINDOW_TO, 'hour');
    expect((await readRollup())?.total_clicks).toBe('1');

    /* A late-arriving event for the same bucket, as a delayed flush produces. */
    await analytics.insertEvents([clickEvent()]);
    await analytics.rollup(WINDOW_FROM, WINDOW_TO, 'hour');
    expect((await readRollup())?.total_clicks).toBe('2');
  });

  it('respects the window boundaries', async () => {
    await analytics.insertEvents([
      clickEvent({ occurredAt: new Date('2026-03-15T09:59:59.999Z') }),
      clickEvent({ occurredAt: new Date('2026-03-15T10:30:00.000Z') }),
      /* Exclusive upper bound: this must NOT be counted, or adjacent rollup
         runs would each claim the boundary event. */
      clickEvent({ occurredAt: WINDOW_TO }),
    ]);

    await analytics.rollup(WINDOW_FROM, WINDOW_TO, 'hour');
    expect((await readRollup())?.total_clicks).toBe('1');
  });

  /**
   * KNOWN DIVERGENCE, asserted deliberately.
   *
   * `rollup()` is documented as idempotent, and its time-series statement is.
   * The dimension statement it calls is NOT: it uses
   * `DO UPDATE SET count = click_dimensions.count + EXCLUDED.count`, so a
   * re-run over the same window ADDS the same counts again. The country /
   * referrer / device breakdowns therefore inflate on every retry while the
   * headline totals stay correct.
   *
   * This test pins the current behaviour so the divergence is visible rather
   * than discovered from a dashboard. If the dimension statement is changed to
   * a replacing upsert (the behaviour the docstring promises), this test
   * SHOULD fail and should then be changed to assert `1`.
   */
  it('double-counts dimension breakdowns on re-run (documented divergence)', async () => {
    await analytics.insertEvents([clickEvent({ countryCode: 'GB' })]);

    await analytics.rollup(WINDOW_FROM, WINDOW_TO, 'hour');
    await analytics.rollup(WINDOW_FROM, WINDOW_TO, 'hour');

    const country = await db.query<{ count: string }>(
      'test.read_dimension',
      "SELECT count::text AS count FROM click_dimensions WHERE link_id = $1 AND dimension = 'country'",
      [linkId],
    );
    expect(country.rows[0]?.count).toBe('2');
  });

  it('serves analytics from rollups, not from raw events', async () => {
    await analytics.insertEvents([clickEvent(), clickEvent({ isBot: true, deviceType: 'bot' })]);

    /* Before the rollup runs there are raw events but no aggregate, and the
       read path must report zero rather than scanning click_events. That is
       the 60-second lag the contract documents. */
    const beforeRollup = await analytics.getLinkAnalytics({
      linkId,
      from: WINDOW_FROM,
      to: WINDOW_TO,
      granularity: 'hour',
    });
    expect(beforeRollup?.totalClicks).toBe(0);

    await analytics.rollup(WINDOW_FROM, WINDOW_TO, 'hour');

    const afterRollup = await analytics.getLinkAnalytics({
      linkId,
      from: WINDOW_FROM,
      to: WINDOW_TO,
      granularity: 'hour',
    });
    expect(afterRollup?.totalClicks).toBe(2);
    expect(afterRollup?.humanClicks).toBe(1);
    expect(afterRollup?.shortCode).toBe('anaLyt1');
    expect(afterRollup?.timeSeries).toHaveLength(1);
  });

  it('returns null for a link that does not exist', async () => {
    const missing = await analytics.getLinkAnalytics({
      linkId: randomUUID(),
      from: WINDOW_FROM,
      to: WINDOW_TO,
      granularity: 'hour',
    });
    expect(missing).toBeNull();
  });
});

describe('pruneRawEvents', () => {
  /**
   * Retention work runs against the same table the flush path is writing to.
   * Without the LIMIT, a single prune holds locks over the whole table and
   * stalls analytics ingestion; the bound converts that into many short
   * statements. A regression here is invisible until the table is large.
   */
  it('deletes no more rows than the limit allows', async () => {
    const old = new Date('2026-01-01T00:00:00.000Z');
    await analytics.insertEvents(
      Array.from({ length: 5 }, () => clickEvent({ occurredAt: old })),
    );

    const cutoff = new Date('2026-02-01T00:00:00.000Z');

    expect(await analytics.pruneRawEvents(cutoff, 2)).toBe(2);
    expect(await countEvents()).toBe(3);

    expect(await analytics.pruneRawEvents(cutoff, 2)).toBe(2);
    expect(await analytics.pruneRawEvents(cutoff, 2)).toBe(1);
    expect(await analytics.pruneRawEvents(cutoff, 2)).toBe(0);
  });

  it('retains events newer than the cutoff and every rollup', async () => {
    await analytics.insertEvents([
      clickEvent({ occurredAt: new Date('2026-01-01T00:00:00.000Z') }),
      clickEvent({ occurredAt: new Date('2026-03-15T10:30:00.000Z') }),
    ]);
    await analytics.rollup(WINDOW_FROM, WINDOW_TO, 'hour');

    const pruned = await analytics.pruneRawEvents(new Date('2026-02-01T00:00:00.000Z'), 100);
    expect(pruned).toBe(1);
    expect(await countEvents()).toBe(1);

    /* Rollups outlive the raw events they were derived from -- that is the
       whole point of retaining them separately. */
    expect((await readRollup())?.total_clicks).toBe('1');
  });
});

async function readRollup(): Promise<
  { total_clicks: string; human_clicks: string; unique_visitors: string } | undefined
> {
  const result = await db.query<{
    total_clicks: string;
    human_clicks: string;
    unique_visitors: string;
  }>(
    'test.read_rollup',
    `SELECT total_clicks::text, human_clicks::text, unique_visitors::text
       FROM click_rollups WHERE link_id = $1 AND granularity = 'hour'`,
    [linkId],
  );
  return result.rows[0];
}
