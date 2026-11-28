import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { SCENARIOS } from '../src/core/validate';
import { nairobiDate } from '../src/core/time';
import { SK, harness, journalFor } from './helpers';

describe('append-only tables (D1 triggers)', () => {
  it('forbid UPDATE and DELETE on the journal, events and callbacks', async () => {
    const h = harness();
    const p = await h.pay({ scenario: 'success' });
    await h.tick(3000);
    const id = p.body.data.id;
    const db = h.env.DB;
    const attempts = [
      db.prepare('UPDATE journal_entries SET amount_cents = 1 WHERE payment_id = ?').bind(id),
      db.prepare('DELETE FROM journal_entries WHERE payment_id = ?').bind(id),
      db.prepare("UPDATE payment_events SET summary = 'x' WHERE payment_id = ?").bind(id),
      db.prepare('DELETE FROM payment_events WHERE payment_id = ?').bind(id),
      db.prepare('UPDATE callbacks SET result_code = 1 WHERE payment_id = ?').bind(id),
      db.prepare('DELETE FROM callbacks WHERE payment_id = ?').bind(id),
      db.prepare('DELETE FROM payments WHERE id = ?').bind(id),
    ];
    for (const stmt of attempts) {
      await expect(stmt.run()).rejects.toThrow(/append-only|never deleted/);
    }
    const n = await db
      .prepare('SELECT COUNT(*) AS n FROM journal_entries WHERE payment_id = ?')
      .bind(id)
      .first<{ n: number }>();
    expect(n?.n).toBe(2);
  });

  it('the unique constraint refuses a second capture for the same payment', async () => {
    const h = harness();
    const p = await h.pay({ scenario: 'success' });
    await h.tick(3000);
    await expect(
      h.env.DB.prepare(
        "INSERT INTO journal_entries (posting_id, payment_id, posting_kind, account, direction, amount_cents, created_at) VALUES ('x', ?, 'capture', 'mpesa_clearing', 'debit', 100, 0)",
      )
        .bind(p.body.data.id)
        .run(),
    ).rejects.toThrow(/UNIQUE/);
  });

  it('rejects non-integer or non-positive amounts at the database level', async () => {
    const h = harness();
    const p = await h.pay({ scenario: 'insufficient_funds' });
    for (const amount of [10.5, 0, -100]) {
      await expect(
        h.env.DB.prepare(
          "INSERT INTO journal_entries (posting_id, payment_id, posting_kind, account, direction, amount_cents, created_at) VALUES ('y', ?, 'capture', 'mpesa_clearing', 'debit', ?, 0)",
        )
          .bind(p.body.data.id, amount)
          .run(),
      ).rejects.toThrow(/CHECK/);
    }
  });
});

describe('journal property: any mix of scenarios keeps the books balanced', () => {
  it('debits equal credits, every success has exactly one posting, nothing else is posted', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            scenario: fc.constantFrom(...SCENARIOS),
            amount: fc.integer({ min: 1, max: 150_000 }),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        async (orders) => {
          const h = harness();
          const ids: string[] = [];
          for (const o of orders) {
            const r = await h.pay({ ...o, key: SK });
            expect(r.status).toBe(202);
            ids.push(r.body.data.id);
          }
          for (const step of [3000, 1000, 56_000, 30_000, 15_000]) await h.tick(step);

          const rec = await h.request('GET', `/v1/reconciliation?date=${nairobiDate(h.now())}`);
          const ledger = rec.body.data.ledger;
          expect(ledger.balanced).toBe(true);
          expect(ledger.day.balanced).toBe(true);
          expect(ledger.succeeded_without_posting).toEqual([]);
          expect(ledger.postings_without_success).toEqual([]);

          const expectedCents = orders
            .filter((o) => o.scenario === 'success' || o.scenario === 'duplicate_callback')
            .reduce((a, o) => a + o.amount * 100, 0);
          expect(ledger.day.debit_cents).toBe(expectedCents);
          expect(ledger.day.credit_cents).toBe(expectedCents);
          // And independently of the day view: this run's own postings.
          let own = 0;
          for (const id of ids) {
            for (const e of await journalFor(h.env, id)) if (e.direction === 'debit') own += e.amount_cents;
          }
          expect(own).toBe(expectedCents);
          for (const id of ids) {
            const p = await h.get(id);
            expect(p.status).not.toBe('pending');
          }
        },
      ),
      { numRuns: 15 },
    );
  });
});
