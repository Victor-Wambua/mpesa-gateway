import { stkCredentials } from '../core/password';
import type { StkPushInput } from './types';

/**
 * Request bodies for STK Push and STK Query. Field names follow the commonly
 * documented Daraja contract; NOT verified against Safaricom's official docs.
 */
export interface ShortcodeCreds {
  shortcode: string;
  passkey: string;
}

export function stkPushBody(creds: ShortcodeCreds, input: StkPushInput, nowMs: number) {
  const { Password, Timestamp } = stkCredentials(creds.shortcode, creds.passkey, nowMs);
  return {
    BusinessShortCode: creds.shortcode,
    Password,
    Timestamp,
    TransactionType: 'CustomerPayBillOnline',
    Amount: input.amount,
    PartyA: input.phone,
    PartyB: creds.shortcode,
    PhoneNumber: input.phone,
    CallBackURL: input.callbackUrl,
    AccountReference: input.reference.slice(0, 12),
    TransactionDesc: (input.description || 'Payment').slice(0, 13),
  };
}

export function stkQueryBody(creds: ShortcodeCreds, checkoutRequestId: string, nowMs: number) {
  const { Password, Timestamp } = stkCredentials(creds.shortcode, creds.passkey, nowMs);
  return {
    BusinessShortCode: creds.shortcode,
    Password,
    Timestamp,
    CheckoutRequestID: checkoutRequestId,
  };
}
