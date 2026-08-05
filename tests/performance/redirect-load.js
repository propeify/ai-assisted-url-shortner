/**
 * k6 load test — redirect path (Tier 0).
 *
 * PURPOSE: turn the latency NFRs from assertions into measurements. Until this
 * runs, "p99 < 25ms" is a claim, not a result.
 *
 * Run:
 *   k6 run tests/performance/redirect-load.js
 *   k6 run -e BASE_URL=http://localhost:3111 -e CODES=abc1234,xyz9876 tests/performance/redirect-load.js
 *
 * Seed data first (scripts/seed-load-test.sh) — a load test against 404s
 * measures the negative-cache path, not the redirect path, and will report
 * impressively wrong numbers.
 */

import http from 'k6/http';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:3000';

/* Codes to exercise. Supplying real ones is essential: an unseeded run
   measures 404 handling and produces a flattering, meaningless p99. */
const CODES = (__ENV.CODES || '').split(',').filter((c) => c.length > 0);

const redirectDuration = new Trend('redirect_duration', true);
const redirectSuccess = new Rate('redirect_success_rate');
const notFound = new Counter('redirect_not_found');

export const options = {
  scenarios: {
    /* Ramp to the NFR-5 target of 2,000 redirect RPS.
       `constant-arrival-rate` (open model), not `constant-vus` (closed model):
       a closed model throttles itself when the server slows down, which hides
       exactly the degradation this test exists to find. An open model keeps
       offering load regardless, which is how real traffic behaves. */
    ramp_to_target: {
      executor: 'ramping-arrival-rate',
      startRate: 100,
      timeUnit: '1s',
      preAllocatedVUs: 100,
      maxVUs: 1000,
      stages: [
        { target: 500, duration: '30s' },
        { target: 1000, duration: '30s' },
        { target: 2000, duration: '60s' }, // NFR-5 peak
        { target: 2000, duration: '60s' }, // hold
        { target: 0, duration: '15s' },
      ],
    },
  },

  /* Thresholds ARE the NFRs, encoded so the test fails rather than merely
     reporting. A load test that always passes tells you nothing. */
  thresholds: {
    // NFR-1: p50 < 5ms, p99 < 25ms, p99.9 < 60ms (server-side).
    // Measured client-side here, so these include local loopback overhead and
    // are deliberately looser than the server-side budget.
    'http_req_duration{expected_response:true}': ['p(50)<15', 'p(99)<50', 'p(99.9)<120'],
    // NFR-7: 99.95% availability on the redirect tier.
    redirect_success_rate: ['rate>0.9995'],
    http_req_failed: ['rate<0.0005'],
  },

  // Redirects are followed by default, which would measure the DESTINATION's
  // latency rather than ours. This is the single most common way a shortener
  // load test produces nonsense.
  noVUConnectionReuse: false,
  discardResponseBodies: true,
};

export function setup() {
  if (CODES.length === 0) {
    throw new Error(
      'No CODES supplied. Run scripts/seed-load-test.sh first, then pass ' +
        '-e CODES=code1,code2,... — an unseeded run measures 404 handling.',
    );
  }

  const health = http.get(`${BASE_URL}/health`);
  if (health.status !== 200) {
    throw new Error(`Service is not healthy at ${BASE_URL} (status ${health.status})`);
  }

  const body = health.json();
  if (body.checks && body.checks.redis === 'down') {
    // Not fatal: this is a legitimate degraded configuration to measure. But
    // the result must not be reported as the cached-path number.
    console.warn('Redis is DOWN — measuring the DEGRADED path, not the cached path.');
  }

  return { codes: CODES };
}

export default function (data) {
  const code = data.codes[Math.floor(Math.random() * data.codes.length)];

  const response = http.get(`${BASE_URL}/${code}`, {
    redirects: 0, // measure OUR latency, not the destination's
    tags: { name: 'redirect' },
  });

  redirectDuration.add(response.timings.duration);

  const ok = response.status === 302 || response.status === 301;
  redirectSuccess.add(ok);
  if (response.status === 404) notFound.add(1);

  check(response, {
    'status is a redirect': (r) => r.status === 302 || r.status === 301,
    'Location header present': (r) => r.headers['Location'] !== undefined,
    'no server error': (r) => r.status < 500,
  });
}

export function handleSummary(data) {
  const metric = data.metrics.http_req_duration;
  const lines = [
    '',
    '=== Redirect path (Tier 0) ===',
    `  requests    : ${data.metrics.http_reqs ? data.metrics.http_reqs.values.count : 0}`,
    `  throughput  : ${data.metrics.http_reqs ? data.metrics.http_reqs.values.rate.toFixed(0) : 0} rps`,
    metric ? `  p50         : ${metric.values['p(50)'].toFixed(2)} ms` : '',
    metric ? `  p95         : ${metric.values['p(95)'].toFixed(2)} ms` : '',
    metric ? `  p99         : ${metric.values['p(99)'].toFixed(2)} ms` : '',
    `  failed      : ${(data.metrics.http_req_failed.values.rate * 100).toFixed(4)}%`,
    '',
  ];

  return {
    stdout: lines.filter((l) => l !== '').join('\n') + '\n',
    'tests/performance/results/redirect-summary.json': JSON.stringify(data, null, 2),
  };
}
