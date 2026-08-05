import { describe, expect, it, vi } from 'vitest';

import { CircuitBreaker, CircuitOpenError, type CircuitBreakerOptions } from './CircuitBreaker.js';
import { Singleflight } from './singleflight.js';

/** Controllable clock -- no test may depend on wall-clock timing. */
function fakeClock(start = 0) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

const fail = () => Promise.reject(new Error('dependency down'));
const succeed = () => Promise.resolve('ok');

describe('CircuitBreaker', () => {
  const build = (overrides: Partial<CircuitBreakerOptions> = {}) => {
    const clock = fakeClock();
    const breaker = new CircuitBreaker({
      name: 'test',
      failureThreshold: 3,
      resetTimeoutMs: 1000,
      now: clock.now,
      ...overrides,
    });
    return { breaker, clock };
  };

  it('rejects an invalid threshold', () => {
    expect(
      () => new CircuitBreaker({ name: 't', failureThreshold: 0, resetTimeoutMs: 1 }),
    ).toThrow();
  });

  it('starts closed and passes calls through', async () => {
    const { breaker } = build();
    await expect(breaker.execute(succeed)).resolves.toBe('ok');
    expect(breaker.currentState).toBe('closed');
  });

  it('opens after the configured consecutive failures', async () => {
    const { breaker } = build();

    for (let i = 0; i < 3; i += 1) {
      await expect(breaker.execute(fail)).rejects.toThrow('dependency down');
    }

    expect(breaker.currentState).toBe('open');
  });

  it('resets the failure count on an intervening success', async () => {
    /* Consecutive, not cumulative: an intermittently flaky dependency should
       not trip the breaker. */
    const { breaker } = build();

    await expect(breaker.execute(fail)).rejects.toThrow();
    await expect(breaker.execute(fail)).rejects.toThrow();
    await expect(breaker.execute(succeed)).resolves.toBe('ok');
    await expect(breaker.execute(fail)).rejects.toThrow();
    await expect(breaker.execute(fail)).rejects.toThrow();

    expect(breaker.currentState).toBe('closed');
  });

  it('rejects instantly while open without invoking the dependency', async () => {
    /* This is the entire point: 500 requests must not each wait 250ms for a
       timeout on a dependency already known to be down. */
    const { breaker } = build();
    for (let i = 0; i < 3; i += 1) await breaker.execute(fail).catch(() => undefined);

    const operation = vi.fn(succeed);
    await expect(breaker.execute(operation)).rejects.toThrow(CircuitOpenError);
    expect(operation).not.toHaveBeenCalled();
  });

  it('moves to half-open once the reset timeout elapses', async () => {
    const { breaker, clock } = build();
    for (let i = 0; i < 3; i += 1) await breaker.execute(fail).catch(() => undefined);
    expect(breaker.currentState).toBe('open');

    clock.advance(999);
    expect(breaker.currentState).toBe('open');

    clock.advance(1);
    expect(breaker.currentState).toBe('half_open');
  });

  it('closes when the half-open probe succeeds', async () => {
    const { breaker, clock } = build();
    for (let i = 0; i < 3; i += 1) await breaker.execute(fail).catch(() => undefined);
    clock.advance(1000);

    await expect(breaker.execute(succeed)).resolves.toBe('ok');
    expect(breaker.currentState).toBe('closed');
  });

  it('re-opens and restarts the full timeout when the probe fails', async () => {
    const { breaker, clock } = build();
    for (let i = 0; i < 3; i += 1) await breaker.execute(fail).catch(() => undefined);
    clock.advance(1000);

    await expect(breaker.execute(fail)).rejects.toThrow('dependency down');
    expect(breaker.currentState).toBe('open');

    clock.advance(999);
    expect(breaker.currentState).toBe('open');
  });

  it('admits exactly one probe in half-open', async () => {
    /* Letting the full load through to test recovery re-saturates a
       dependency that is only just coming back -- the thundering-herd-on-
       recovery bug. */
    const { breaker, clock } = build();
    for (let i = 0; i < 3; i += 1) await breaker.execute(fail).catch(() => undefined);
    clock.advance(1000);

    let releaseProbe: (() => void) | undefined;
    const slowProbe = () =>
      new Promise<string>((resolve) => {
        releaseProbe = () => {
          resolve('ok');
        };
      });

    const probe = breaker.execute(slowProbe);
    /* Second concurrent caller must be rejected, not queued. */
    await expect(breaker.execute(succeed)).rejects.toThrow(CircuitOpenError);

    releaseProbe!();
    await expect(probe).resolves.toBe('ok');
    expect(breaker.currentState).toBe('closed');
  });

  it('reports state transitions for metrics', async () => {
    const onStateChange = vi.fn();
    const { breaker, clock } = build({ onStateChange });

    for (let i = 0; i < 3; i += 1) await breaker.execute(fail).catch(() => undefined);
    expect(onStateChange).toHaveBeenCalledWith('closed', 'open', 'test');

    clock.advance(1000);
    await breaker.execute(succeed);
    expect(onStateChange).toHaveBeenCalledWith('half_open', 'closed', 'test');
  });

  describe('executeWithFallback', () => {
    it('returns the operation result when healthy', async () => {
      const { breaker } = build();
      await expect(breaker.executeWithFallback(succeed, () => 'fallback')).resolves.toBe('ok');
    });

    it('falls back on failure', async () => {
      const { breaker } = build();
      await expect(breaker.executeWithFallback(fail, () => 'fallback')).resolves.toBe('fallback');
    });

    it('falls back instantly once open', async () => {
      const { breaker } = build();
      for (let i = 0; i < 3; i += 1) {
        await breaker.executeWithFallback(fail, () => 'fallback');
      }

      const operation = vi.fn(succeed);
      await expect(breaker.executeWithFallback(operation, () => 'fallback')).resolves.toBe(
        'fallback',
      );
      expect(operation).not.toHaveBeenCalled();
    });
  });

  it('can be forced closed operationally', async () => {
    const { breaker } = build();
    for (let i = 0; i < 3; i += 1) await breaker.execute(fail).catch(() => undefined);
    expect(breaker.isOpen).toBe(true);

    breaker.reset();
    expect(breaker.currentState).toBe('closed');
    await expect(breaker.execute(succeed)).resolves.toBe('ok');
  });

  it('tracks counters for observability', async () => {
    const { breaker } = build();
    await breaker.execute(succeed);
    await breaker.execute(fail).catch(() => undefined);

    const stats = breaker.stats();
    expect(stats.totalSuccesses).toBe(1);
    expect(stats.totalFailures).toBe(1);
    expect(stats.name).toBe('test');
  });
});

describe('Singleflight', () => {
  it('collapses concurrent calls for the same key into one execution', async () => {
    /* The cache-stampede scenario: an expiring hot key must not produce one
       database query per in-flight request. */
    const flight = new Singleflight<string>();
    const operation = vi.fn(async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return 'result';
    });

    const results = await Promise.all(
      Array.from({ length: 2000 }, () => flight.do('hot-key', operation)),
    );

    expect(operation).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(2000);
    expect(new Set(results)).toEqual(new Set(['result']));
  });

  it('does not conflate different keys', async () => {
    const flight = new Singleflight<string>();
    const operation = vi.fn((value: string) => Promise.resolve(value));

    const [a, b] = await Promise.all([
      flight.do('a', () => operation('a')),
      flight.do('b', () => operation('b')),
    ]);

    expect(a).toBe('a');
    expect(b).toBe('b');
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it('clears the entry after completion so later calls re-execute', async () => {
    const flight = new Singleflight<number>();
    let calls = 0;
    const operation = () => Promise.resolve((calls += 1));

    await flight.do('k', operation);
    await flight.do('k', operation);

    expect(calls).toBe(2);
    expect(flight.pending).toBe(0);
  });

  it('propagates rejection to every waiter without poisoning the key', async () => {
    /* A failed shared promise must not be left cached, or every subsequent
       caller inherits the same failure forever. */
    const flight = new Singleflight<string>();
    const failing = () => Promise.reject(new Error('boom'));

    const waiters = Array.from({ length: 10 }, () => flight.do('k', failing));
    await Promise.all(waiters.map((p) => expect(p).rejects.toThrow('boom')));

    expect(flight.pending).toBe(0);
    await expect(flight.do('k', succeed)).resolves.toBe('ok');
  });
});
