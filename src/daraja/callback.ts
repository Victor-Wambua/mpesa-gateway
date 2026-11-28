/**
 * Parses an STK result callback. Expected shape (as commonly documented; not
 * verified against Safaricom's official docs by this project):
 *
 * { Body: { stkCallback: { MerchantRequestID, CheckoutRequestID, ResultCode, ResultDesc,
 *   CallbackMetadata?: { Item: [{ Name: "Amount", Value }, { Name: "MpesaReceiptNumber", Value },
 *   { Name: "TransactionDate", Value }, { Name: "PhoneNumber", Value }] } } } }
 *
 * Tolerant of ResultCode arriving as a numeric string. Returns null for anything else.
 */
export interface ParsedCallback {
  merchantRequestId: string | null;
  checkoutRequestId: string;
  resultCode: number;
  resultDesc: string;
  amount: number | null;
  receipt: string | null;
  phone: string | null;
}

export function parseStkCallback(body: unknown): ParsedCallback | null {
  const cb = (body as { Body?: { stkCallback?: Record<string, unknown> } } | null)?.Body?.stkCallback;
  if (!cb || typeof cb !== 'object') return null;
  const checkout = cb.CheckoutRequestID;
  if (typeof checkout !== 'string' || checkout.length === 0 || checkout.length > 128) return null;
  const code = toInt(cb.ResultCode);
  if (code === null) return null;
  const items = (cb.CallbackMetadata as { Item?: unknown } | undefined)?.Item;
  const meta = new Map<string, unknown>();
  if (Array.isArray(items)) {
    for (const it of items) {
      if (it && typeof it === 'object' && typeof (it as { Name?: unknown }).Name === 'string') {
        meta.set((it as { Name: string }).Name, (it as { Value?: unknown }).Value);
      }
    }
  }
  const phone = meta.get('PhoneNumber');
  const receipt = meta.get('MpesaReceiptNumber');
  return {
    merchantRequestId: typeof cb.MerchantRequestID === 'string' ? cb.MerchantRequestID : null,
    checkoutRequestId: checkout,
    resultCode: code,
    resultDesc: typeof cb.ResultDesc === 'string' ? cb.ResultDesc.slice(0, 200) : '',
    amount: toInt(meta.get('Amount')),
    receipt: typeof receipt === 'string' ? receipt.slice(0, 32) : null,
    phone: phone === undefined || phone === null ? null : String(phone),
  };
}

export function toInt(v: unknown): number | null {
  if (typeof v === 'number' && Number.isSafeInteger(v)) return v;
  if (typeof v === 'string' && /^-?\d{1,9}$/.test(v.trim())) return Number(v.trim());
  return null;
}
