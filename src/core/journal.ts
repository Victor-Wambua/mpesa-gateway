/** Double-entry postings. Integer cents only. */

export type Account = 'mpesa_clearing' | 'merchant_payable';
export interface Entry {
  account: Account;
  direction: 'debit' | 'credit';
  amount_cents: number;
}

export function kesToCents(amountKes: number): number {
  if (!Number.isSafeInteger(amountKes) || amountKes <= 0) {
    throw new RangeError('amount must be a positive whole number of KES');
  }
  const cents = amountKes * 100;
  if (!Number.isSafeInteger(cents)) throw new RangeError('amount too large');
  return cents;
}

/** On a verified success: Dr mpesa_clearing / Cr merchant_payable. */
export function capturePosting(amountKes: number): Entry[] {
  const c = kesToCents(amountKes);
  return [
    { account: 'mpesa_clearing', direction: 'debit', amount_cents: c },
    { account: 'merchant_payable', direction: 'credit', amount_cents: c },
  ];
}

export function balance(entries: readonly Entry[]): {
  debit_cents: number;
  credit_cents: number;
  balanced: boolean;
} {
  let debit = 0;
  let credit = 0;
  for (const e of entries) {
    if (!Number.isSafeInteger(e.amount_cents) || e.amount_cents <= 0) {
      return { debit_cents: debit, credit_cents: credit, balanced: false };
    }
    if (e.direction === 'debit') debit += e.amount_cents;
    else credit += e.amount_cents;
  }
  return { debit_cents: debit, credit_cents: credit, balanced: debit === credit };
}
