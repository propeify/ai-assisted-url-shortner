#!/usr/bin/env node
/**
 * Zero-dependency latency harness for the redirect path.
 *
 * WHY THIS EXISTS ALONGSIDE THE k6 SCRIPT.
 * k6 is the right tool for the full NFR-5 load profile (2,000 RPS, open
 * model, ramping arrival rate) and `tests/performance/redirect-load.js` is
 * written for it. But k6 is a separate binary install, and an unmeasured
 * latency NFR is worse than a roughly-measured one. This harness needs
 * nothing but Node, so the p50/p99 claim can be checked on any machine that
 * can run the service at all.
 *
 * WHAT IT DOES NOT DO. It is a closed-model harness: it keeps a fixed number
 * of requests in flight, so it throttles itself when the server slows down and
 * therefore UNDERSTATES degradation under overload. It is adequate for
 * measuring latency at a given concurrency; it is not a substitute for the k6
 * run when validating behaviour at saturation.
 *
 * Usage:
 *   node scripts/measure-redirect-latency.mjs --url http://localhost:3111 \
 *        --codes abc1234,xyz9876 --concurrency 50 --duration 10
 */

import http from 'node:http';
import { performance } from 'node:perf_hooks';

function parseArgs() {
  const args = new Map();
  for (let i = 2; i < process.argv.length; i += 2) {
    const key = process.argv[i]?.replace(/^--/, '');
    if (key !== undefined) args.set(key, process.argv[i + 1]);
  }
  return {
    url: args.get('url') ?? 'http://localhost:3000',
    codes: (args.get('codes') ?? '').split(',').filter((c) => c.length > 0),
    concurrency: Number.parseInt(args.get('concurrency') ?? '50', 10),
    durationSec: Number.parseInt(args.get('duration') ?? '10', 10),
    warmupSec: Number.parseInt(args.get('warmup') ?? '2', 10),
  };
}

const config = parseArgs();

if (config.codes.length === 0) {
  console.error(
    'No --codes supplied. Measuring 404s would produce a flattering, meaningless number.',
  );
  process.exit(1);
}

const target = new URL(config.url);

/* Keep-alive matters: without it every request pays a TCP handshake and the
   measurement reports connection setup rather than handler latency. Real
   clients behind a load balancer reuse connections. */
const agent = new http.Agent({
  keepAlive: true,
  maxSockets: config.concurrency,
  maxFreeSockets: config.concurrency,
});

function request(code) {
  return new Promise((resolve) => {
    const started = performance.now();
    const req = http.request(
      {
        agent,
        hostname: target.hostname,
        port: target.port,
        path: `/${code}`,
        method: 'GET',
      },
      (res) => {
        /* Must drain the response, or sockets are never released back to the
           agent and throughput collapses after maxSockets requests. */
        res.resume();
        res.on('end', () => resolve({ ms: performance.now() - started, status: res.statusCode }));
      },
    );
    req.on('error', () => resolve({ ms: performance.now() - started, status: 0 }));
    req.end();
  });
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index];
}

async function runPhase(durationSec, collect) {
  const deadline = Date.now() + durationSec * 1000;
  let inFlight = 0;
  let done = false;

  return new Promise((resolve) => {
    const pump = () => {
      while (inFlight < config.concurrency && Date.now() < deadline) {
        inFlight += 1;
        const code = config.codes[Math.floor(Math.random() * config.codes.length)];
        void request(code).then((result) => {
          inFlight -= 1;
          if (collect) collect(result);
          if (Date.now() < deadline) {
            pump();
          } else if (inFlight === 0 && !done) {
            done = true;
            resolve();
          }
        });
      }
    };
    pump();
  });
}

async function main() {
  console.log(`\nTarget      : ${config.url}`);
  console.log(`Codes       : ${config.codes.length}`);
  console.log(`Concurrency : ${config.concurrency}`);
  console.log(`Duration    : ${config.durationSec}s (after ${config.warmupSec}s warmup)\n`);

  /* Warm-up is not optional. The first requests populate the cache tiers and
     trigger V8 JIT; including them reports a p99 dominated by cold start. */
  process.stdout.write('Warming up...');
  await runPhase(config.warmupSec, null);
  process.stdout.write(' done\n');

  const latencies = [];
  const statuses = new Map();
  process.stdout.write('Measuring...');
  const started = performance.now();

  await runPhase(config.durationSec, (result) => {
    latencies.push(result.ms);
    statuses.set(result.status, (statuses.get(result.status) ?? 0) + 1);
  });

  const elapsedSec = (performance.now() - started) / 1000;
  process.stdout.write(' done\n');

  latencies.sort((a, b) => a - b);
  const redirects = (statuses.get(302) ?? 0) + (statuses.get(301) ?? 0);
  const successRate = latencies.length === 0 ? 0 : redirects / latencies.length;

  console.log('\n=== Redirect latency (client-side, includes loopback overhead) ===\n');
  console.log(`  requests    : ${latencies.length}`);
  console.log(`  throughput  : ${(latencies.length / elapsedSec).toFixed(0)} rps`);
  console.log(`  p50         : ${percentile(latencies, 50).toFixed(2)} ms`);
  console.log(`  p95         : ${percentile(latencies, 95).toFixed(2)} ms`);
  console.log(`  p99         : ${percentile(latencies, 99).toFixed(2)} ms`);
  console.log(`  p99.9       : ${percentile(latencies, 99.9).toFixed(2)} ms`);
  console.log(`  max         : ${percentile(latencies, 100).toFixed(2)} ms`);
  console.log(`  success     : ${(successRate * 100).toFixed(3)}%`);
  console.log(`  statuses    : ${[...statuses].map(([s, n]) => `${s}=${n}`).join(' ')}`);

  /* NFR-1 targets are SERVER-side; these numbers are client-side and include
     loopback and Node client overhead, so the gates below are deliberately
     looser than the stated budget. */
  const gates = [
    ['p50 < 15ms', percentile(latencies, 50) < 15],
    ['p99 < 50ms', percentile(latencies, 99) < 50],
    ['success > 99.95%', successRate > 0.9995],
  ];

  console.log('\n=== Gates ===\n');
  let failed = false;
  for (const [name, passed] of gates) {
    console.log(`  ${passed ? 'PASS' : 'FAIL'}  ${name}`);
    if (!passed) failed = true;
  }
  console.log('');

  process.exit(failed ? 1 : 0);
}

await main();
