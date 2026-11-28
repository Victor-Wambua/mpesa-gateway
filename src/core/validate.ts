import { normalisePhone } from './phone';

export const SCENARIOS = [
  'success',
  'insufficient_funds',
  'wrong_pin',
  'cancelled_by_user',
  'timeout_no_callback',
  'duplicate_callback',
  'late_success',
  'callback_then_query_disagree',
] as const;
export type Scenario = (typeof SCENARIOS)[number];

export const MIN_AMOUNT = 1;
export const MAX_AMOUNT = 150_000;

export interface PaymentRequest {
  amount: number;
  phone: string; // normalised 2547XXXXXXXX / 2541XXXXXXXX
  reference: string;
  description: string | null;
  scenario: Scenario | null;
}

export type Validation = { ok: true; value: PaymentRequest } | { ok: false; field: string; message: string };

const ALLOWED_FIELDS = new Set(['amount', 'phone', 'reference', 'description', 'scenario']);

export function validatePaymentRequest(body: unknown, mode: 'mock' | 'sandbox'): Validation {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, field: 'body', message: 'Body must be a JSON object.' };
  }
  const b = body as Record<string, unknown>;
  for (const k of Object.keys(b)) {
    if (!ALLOWED_FIELDS.has(k)) return { ok: false, field: k, message: `Unknown field "${k}".` };
  }
  const { amount, phone, reference, description, scenario } = b;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount)) {
    return { ok: false, field: 'amount', message: 'amount must be a whole number of KES.' };
  }
  if (amount < MIN_AMOUNT || amount > MAX_AMOUNT) {
    return {
      ok: false,
      field: 'amount',
      message: `amount must be between ${MIN_AMOUNT} and ${MAX_AMOUNT} KES.`,
    };
  }
  const normalised = normalisePhone(phone);
  if (!normalised) {
    return {
      ok: false,
      field: 'phone',
      message: 'phone must be a Kenyan mobile number: 07XXXXXXXX, 01XXXXXXXX or 2547XXXXXXXX.',
    };
  }
  if (
    typeof reference !== 'string' ||
    reference.length < 1 ||
    reference.length > 64 ||
    !/^[A-Za-z0-9._:-]+$/.test(reference)
  ) {
    return {
      ok: false,
      field: 'reference',
      message: 'reference must be 1-64 characters: letters, digits, dot, underscore, colon or dash.',
    };
  }
  if (description !== undefined && (typeof description !== 'string' || description.length > 40)) {
    return {
      ok: false,
      field: 'description',
      message: 'description must be a string of at most 40 characters.',
    };
  }
  if (scenario !== undefined) {
    if (mode !== 'mock') {
      return {
        ok: false,
        field: 'scenario',
        message: 'scenario is only accepted in mock mode.',
      };
    }
    if (typeof scenario !== 'string' || !(SCENARIOS as readonly string[]).includes(scenario)) {
      return {
        ok: false,
        field: 'scenario',
        message: `scenario must be one of: ${SCENARIOS.join(', ')}.`,
      };
    }
  }
  return {
    ok: true,
    value: {
      amount,
      phone: normalised,
      reference,
      description: typeof description === 'string' ? description : null,
      scenario: mode === 'mock' ? ((scenario as Scenario | undefined) ?? 'success') : null,
    },
  };
}
