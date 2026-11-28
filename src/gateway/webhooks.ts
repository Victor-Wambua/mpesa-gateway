import { signWebhook } from '../core/signing';
import type { Deps } from './payments';
import { insertEvent } from './store';

export const MAX_WEBHOOK_ATTEMPTS = 8;
const WEBHOOK_TIMEOUT_MS = 5000;

/** Backoff after the nth failed attempt (1-based): 1, 2, 4, 8 ... minutes, capped at 60. */
export function backoffMs(attempt: number): number {
  return Math.min(60, 2 ** Math.max(0, attempt - 1)) * 60_000;
}

interface DeliveryRow {
  id: string;
  payment_id: string;
  event: string;
  url: string;
  payload: string;
  attempts: number;
}

/** Sends due webhook deliveries. Returns the number of HTTP attempts made. */
export async function deliverDueWebhooks(
  deps: Deps,
  budget: number,
  doFetch: typeof fetch = (...a) => fetch(...a),
): Promise<number> {
  const { db } = deps;
  if (budget <= 0) return 0;
  const secret = deps.cfg.webhookSigningSecret;
  const due = await db
    .prepare(
      "SELECT id, payment_id, event, url, payload, attempts FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?",
    )
    .bind(deps.now(), budget)
    .all<DeliveryRow>();
  let attempts = 0;
  for (const d of due.results) {
    const now = deps.now();
    const attempt = d.attempts + 1;
    if (!secret || !/^https:\/\//.test(d.url)) {
      await db
        .prepare("UPDATE webhook_deliveries SET status = 'failed', attempts = ?, last_error = ? WHERE id = ?")
        .bind(attempt, !secret ? 'WEBHOOK_SIGNING_SECRET is not set' : 'webhook URL must be https', d.id)
        .run();
      continue;
    }
    attempts++;
    let status: number | null = null;
    let error: string | null = null;
    try {
      const signature = await signWebhook(secret, d.payload, Math.floor(now / 1000));
      const res = await doFetch(d.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Gateway-Signature': signature,
          'X-Gateway-Event': d.event,
        },
        body: d.payload,
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
        redirect: 'manual',
      });
      status = res.status;
      if (!res.ok) error = `HTTP ${res.status}`;
    } catch (e) {
      error = e instanceof Error ? e.name : 'network error';
    }
    if (error === null) {
      await db.batch([
        db
          .prepare(
            "UPDATE webhook_deliveries SET status = 'delivered', attempts = ?, last_status_code = ?, last_error = NULL, delivered_at = ? WHERE id = ?",
          )
          .bind(attempt, status, now, d.id),
        insertEvent(db, d.payment_id, now, {
          kind: 'webhook_sent',
          summary: `Webhook ${d.event} delivered (attempt ${attempt})`,
          detail: { event: d.event, status },
        }),
      ]);
    } else {
      const giveUp = attempt >= MAX_WEBHOOK_ATTEMPTS;
      await db
        .prepare(
          'UPDATE webhook_deliveries SET status = ?, attempts = ?, last_status_code = ?, last_error = ?, next_attempt_at = ? WHERE id = ?',
        )
        .bind(giveUp ? 'failed' : 'pending', attempt, status, error, now + backoffMs(attempt), d.id)
        .run();
    }
  }
  return attempts;
}
