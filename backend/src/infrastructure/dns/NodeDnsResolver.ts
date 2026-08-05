import { Resolver } from 'node:dns/promises';

import type { DnsResolver } from '../../domain/link/DestinationUrl.js';

/**
 * DNS resolver backed by Node's resolver.
 *
 * Uses `Resolver` rather than the module-level `dns.resolve*` helpers so the
 * timeout and retry budget are scoped to this instance. The module-level
 * functions read from global state that any dependency can mutate.
 *
 * Both A and AAAA records are resolved, and BOTH are returned. Checking only
 * IPv4 leaves an obvious bypass: a hostname with a public A record and a
 * private AAAA record would pass validation while remaining usable to reach
 * the private address over IPv6.
 *
 * A failure in one family is not fatal -- plenty of legitimate hosts publish
 * only A or only AAAA. Only a failure in BOTH is treated as unresolvable, and
 * the caller fails closed on that.
 */
export class NodeDnsResolver implements DnsResolver {
  private readonly resolver: Resolver;

  constructor(timeoutMs: number) {
    /* `tries: 1` -- a hostile or dead nameserver should fail fast rather than
       consume the whole request budget on retries. The caller applies its own
       outer timeout as well. */
    this.resolver = new Resolver({ timeout: timeoutMs, tries: 1 });
  }

  async resolve(hostname: string): Promise<string[]> {
    const [v4, v6] = await Promise.allSettled([
      this.resolver.resolve4(hostname),
      this.resolver.resolve6(hostname),
    ]);

    const addresses: string[] = [];
    if (v4.status === 'fulfilled') addresses.push(...v4.value);
    if (v6.status === 'fulfilled') addresses.push(...v6.value);

    return addresses;
  }
}
