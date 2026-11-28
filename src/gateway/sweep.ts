import { advance, type Deps } from './payments';
import type { PaymentRow } from './store';
import { deliverDueWebhooks } from './webhooks';

/**
 * Free plan: at most 50 subrequests per invocation. The sweep spends at most
 * MAX_QUERIES on STK Queries (+1 OAuth refresh) and MAX_WEBHOOKS on webhooks,
 * leaving headroom. Anything not reached this minute is picked up next minute.
 */
export const MAX_QUERIES = 20;
export const MAX_WEBHOOKS = 20;

export interface SweepReport {
  examined: number;
  advanced: number;
  webhook_attempts: number;
  pruned_rate_limits: number;
}

export async function sweep(deps: Deps, opts: { fetch?: typeof fetch } = {}): Promise<SweepReport> {
  const { db, cfg } = deps;
  const now = deps.now();
  const candidates = await db
    .prepare(
      `SELECT * FROM payments
       WHERE (state = 'pending' AND (created_at <= ? OR awaiting_verification = 1 OR expires_at <= ?))
          OR (state IN ('created', 'requested') AND expires_at <= ?)
       ORDER BY created_at LIMIT ?`,
    )
    .bind(now - cfg.stuckQueryAfterMs, now, now, MAX_QUERIES)
    .all<PaymentRow>();
  let advanced = 0;
  for (const row of candidates.results) {
    try {
      const next = await advance(deps, row);
      if (next.state !== row.state) advanced++;
    } catch {
      // One bad payment must not stop the sweep. It is retried next minute.
    }
  }
  const webhookAttempts = await deliverDueWebhooks(deps, MAX_WEBHOOKS, opts.fetch);
  // Rate-limit counters are not financial records; old windows can go.
  const pruned = await db
    .prepare('DELETE FROM rate_limits WHERE window_start < ?')
    .bind(now - 86_400_000)
    .run();
  return {
    examined: candidates.results.length,
    advanced,
    webhook_attempts: webhookAttempts,
    pruned_rate_limits: pruned.meta.changes,
  };
}
