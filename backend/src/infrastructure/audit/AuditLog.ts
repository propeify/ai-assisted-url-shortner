import type { Database, QueryRow } from '../db/pool.js';
import type { AppLogger } from '../observability/logger.js';

export interface AuditEntry {
  readonly actorId: string | null;
  readonly actorType?: 'api_key' | 'system' | 'admin';
  readonly action: string;
  readonly resource: string;
  readonly resourceId: string | null;
  readonly details?: Record<string, unknown>;
}

/**
 * Append-only audit log.
 *
 * Records the security-relevant mutations: link creation, deletion, key
 * issuance and revocation. There is deliberately no update or delete method --
 * an audit trail that can be amended is not an audit trail.
 *
 * WRITE FAILURES DO NOT FAIL THE REQUEST.
 * This is a genuine trade-off and worth stating rather than burying. If the
 * audit insert fails, the operation it describes has already succeeded, and
 * failing the response would be both misleading (the work was done) and
 * unhelpful (a retry would duplicate it). The failure is logged at error level
 * and alerted on, so a systematic audit outage is visible.
 *
 * For a system under a regulatory regime requiring guaranteed audit capture,
 * this decision would need to invert: the audit write would join the same
 * transaction as the mutation. That is recorded as a known limitation rather
 * than presented as settled.
 */
export class AuditLog {
  constructor(
    private readonly db: Database,
    private readonly logger: AppLogger,
  ) {}

  async record(entry: AuditEntry): Promise<void> {
    try {
      await this.db.query<QueryRow>(
        'audit.insert',
        `INSERT INTO audit_log (actor_id, actor_type, action, resource, resource_id, details)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          entry.actorId,
          entry.actorType ?? 'api_key',
          entry.action,
          entry.resource,
          entry.resourceId,
          /* Must never carry secrets or another tenant's data: this table is
             operator-readable and is exported to the log pipeline. */
          JSON.stringify(entry.details ?? {}),
        ],
      );
    } catch (error) {
      this.logger.error(
        { err: error, action: entry.action, resource: entry.resource },
        'Audit write failed -- the audited operation itself succeeded',
      );
    }
  }
}
