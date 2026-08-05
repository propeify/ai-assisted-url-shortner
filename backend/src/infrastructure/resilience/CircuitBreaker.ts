/**
 * Circuit breaker.
 *
 * WHY THIS EXISTS -- the failure it prevents is counter-intuitive.
 *
 * When Redis becomes unreachable, every command waits for its timeout before
 * failing. At 2,000 requests per second with a 250ms timeout, that means 500
 * requests are simultaneously parked waiting on a dependency that is already
 * known to be down. The event loop saturates, and a Redis outage -- which the
 * architecture explicitly says should only cost LATENCY -- becomes a total
 * outage instead.
 *
 * The breaker converts "wait for the timeout, then fall back" into "fall back
 * immediately". That is the difference between degrading and failing.
 *
 * States:
 *
 *   CLOSED     Normal. Failures counted; threshold consecutive failures open
 *              the circuit.
 *   OPEN       Calls are rejected instantly without touching the dependency.
 *              After resetTimeout, transition to HALF_OPEN.
 *   HALF_OPEN  A single probe is allowed through. Success closes the circuit;
 *              failure re-opens it. Exactly one probe -- letting the full load
 *              through to test recovery would re-saturate an already-struggling
 *              dependency, which is the classic thundering-herd-on-recovery bug.
 */

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface CircuitBreakerOptions {
  /** Consecutive failures required to open the circuit. */
  readonly failureThreshold: number;
  /** Milliseconds to stay open before allowing a probe. */
  readonly resetTimeoutMs: number;
  /** Identifies the breaker in logs and metrics. */
  readonly name: string;
  readonly now?: () => number;
  /** Notified on every state transition, for metrics and alerting. */
  readonly onStateChange?: (from: CircuitState, to: CircuitState, name: string) => void;
}

/** Thrown when the circuit is open. Callers treat this as "use the fallback". */
export class CircuitOpenError extends Error {
  readonly circuitName: string;

  constructor(name: string) {
    super(`Circuit "${name}" is open`);
    this.name = 'CircuitOpenError';
    this.circuitName = name;
  }
}

export class CircuitBreaker {
  private state: CircuitState = 'closed';
  private consecutiveFailures = 0;
  private openedAt = 0;
  /** Guards HALF_OPEN so exactly one probe is in flight. */
  private probeInFlight = false;

  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly name: string;
  private readonly now: () => number;
  private readonly onStateChange:
    ((from: CircuitState, to: CircuitState, name: string) => void) | undefined;

  private totalSuccesses = 0;
  private totalFailures = 0;
  private totalRejections = 0;

  constructor(options: CircuitBreakerOptions) {
    if (options.failureThreshold < 1) {
      throw new Error('failureThreshold must be at least 1');
    }
    this.failureThreshold = options.failureThreshold;
    this.resetTimeoutMs = options.resetTimeoutMs;
    this.name = options.name;
    this.now = options.now ?? (() => Date.now());
    this.onStateChange = options.onStateChange;
  }

  /**
   * Run `operation` under the breaker.
   *
   * @throws CircuitOpenError immediately when open -- the caller should fall
   *         through to its next tier rather than treat this as a hard failure.
   */
  async execute<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.allowRequest()) {
      this.totalRejections += 1;
      throw new CircuitOpenError(this.name);
    }

    const wasProbe = this.state === 'half_open';
    if (wasProbe) this.probeInFlight = true;

    try {
      const result = await operation();
      this.recordSuccess();
      return result;
    } catch (error) {
      this.recordFailure();
      throw error;
    } finally {
      if (wasProbe) this.probeInFlight = false;
    }
  }

  /**
   * Convenience wrapper: run `operation`, falling back on ANY failure --
   * including the circuit being open.
   *
   * This is the form the redirect path uses, because from its perspective
   * "Redis said no" and "Redis is presumed down" have the same handling: go to
   * the next tier.
   */
  async executeWithFallback<T>(
    operation: () => Promise<T>,
    fallback: (error: unknown) => Promise<T> | T,
  ): Promise<T> {
    try {
      return await this.execute(operation);
    } catch (error) {
      return await fallback(error);
    }
  }

  private allowRequest(): boolean {
    if (this.state === 'closed') return true;

    if (this.state === 'open') {
      if (this.now() - this.openedAt >= this.resetTimeoutMs) {
        this.transitionTo('half_open');
        return true;
      }
      return false;
    }

    /* half_open: admit exactly one probe. Admitting the full load here would
       re-saturate a dependency that is only just recovering. */
    return !this.probeInFlight;
  }

  private recordSuccess(): void {
    this.totalSuccesses += 1;
    this.consecutiveFailures = 0;
    if (this.state === 'half_open') this.transitionTo('closed');
  }

  private recordFailure(): void {
    this.totalFailures += 1;
    this.consecutiveFailures += 1;

    if (this.state === 'half_open') {
      /* The probe failed -- the dependency has not recovered. Re-open and
         restart the full timeout rather than probing again immediately. */
      this.transitionTo('open');
      return;
    }

    if (this.state === 'closed' && this.consecutiveFailures >= this.failureThreshold) {
      this.transitionTo('open');
    }
  }

  private transitionTo(next: CircuitState): void {
    if (this.state === next) return;
    const previous = this.state;
    this.state = next;

    if (next === 'open') {
      this.openedAt = this.now();
      this.probeInFlight = false;
    }
    if (next === 'closed') {
      this.consecutiveFailures = 0;
    }

    this.onStateChange?.(previous, next, this.name);
  }

  get currentState(): CircuitState {
    /* Reported lazily so an expired open window reads as half_open without
       requiring a call to have happened first -- otherwise a health endpoint
       would report a stale state on an idle service. */
    if (this.state === 'open' && this.now() - this.openedAt >= this.resetTimeoutMs) {
      return 'half_open';
    }
    return this.state;
  }

  get isOpen(): boolean {
    return this.currentState === 'open';
  }

  stats(): {
    name: string;
    state: CircuitState;
    consecutiveFailures: number;
    totalSuccesses: number;
    totalFailures: number;
    totalRejections: number;
  } {
    return {
      name: this.name,
      state: this.currentState,
      consecutiveFailures: this.consecutiveFailures,
      totalSuccesses: this.totalSuccesses,
      totalFailures: this.totalFailures,
      totalRejections: this.totalRejections,
    };
  }

  /** Force closed. Operational escape hatch, exposed via the admin API. */
  reset(): void {
    this.transitionTo('closed');
    this.consecutiveFailures = 0;
  }
}
