import { randomId, sha256Hex } from '../core/crypto';
import { nairobiTimestamp } from '../core/time';
import type { Scenario } from '../core/validate';
import { stkPushBody, stkQueryBody, type ShortcodeCreds } from './bodies';
import type { DarajaClient, StkPushInput, StkPushResult, StkQueryResult } from './types';

/**
 * An in-Worker simulation of the three Daraja calls the gateway uses: OAuth token,
 * STK Push (processrequest) and STK Push Query. Result texts and error codes are
 * illustrative and NOT verified against Safaricom.
 *
 * Every scenario is a pure function of (scenario, elapsed time since the push), so the
 * tests and a visitor on the inspector get the same outcome every time. Callbacks are
 * written to `mock_outbox` with a delivery time and are delivered to the gateway's real
 * callback route by flushMockOutbox().
 */

export const MOCK_CREDS: ShortcodeCreds = { shortcode: '600000', passkey: 'mock-passkey-not-real' };
const MOCK_TOKEN = 'mock-access-token';
/** How long the simulated handset prompt lives before the query reports 1037. */
export const MOCK_PROMPT_EXPIRY_MS = 60_000;
/** late_success: the callback lands this long after the gateway's own deadline. */
export const LATE_SUCCESS_AFTER_DEADLINE_MS = 15_000;

const RESULT: Record<Scenario, { code: number; desc: string }> = {
  success: { code: 0, desc: 'The service request is processed successfully.' },
  duplicate_callback: { code: 0, desc: 'The service request is processed successfully.' },
  late_success: { code: 0, desc: 'The service request is processed successfully.' },
  callback_then_query_disagree: { code: 0, desc: 'The service request is processed successfully.' },
  insufficient_funds: { code: 1, desc: 'The balance is insufficient for the transaction.' },
  wrong_pin: { code: 2001, desc: 'The initiator information is invalid.' },
  cancelled_by_user: { code: 1032, desc: 'Request cancelled by user.' },
  timeout_no_callback: { code: 1037, desc: 'DS timeout user cannot be reached.' },
};

export interface MockOptions {
  db: D1Database;
  now: () => number;
  callbackDelayMs: number;
  timeoutMs: number;
}

interface MockStkRow {
  checkout_request_id: string;
  merchant_request_id: string;
  scenario: Scenario;
  amount: number;
  created_at: number;
}

export class MockDaraja implements DarajaClient {
  readonly mode = 'mock' as const;
  constructor(private readonly o: MockOptions) {}

  /** GET /oauth/v1/generate?grant_type=client_credentials */
  oauth(): { access_token: string; expires_in: string } {
    return { access_token: MOCK_TOKEN, expires_in: '3599' };
  }

  async stkPush(input: StkPushInput): Promise<StkPushResult> {
    const token = this.oauth().access_token;
    const now = this.o.now();
    const request = stkPushBody(MOCK_CREDS, input, now);
    const response = await this.processRequest(request, input.scenario ?? 'success', token);
    if (response.ResponseCode !== '0') {
      return { kind: 'rejected', desc: response.ResponseDescription, request, response };
    }
    return {
      kind: 'accepted',
      merchantRequestId: response.MerchantRequestID,
      checkoutRequestId: response.CheckoutRequestID,
      request,
      response,
    };
  }

  async stkQuery(checkoutRequestId: string): Promise<StkQueryResult> {
    const token = this.oauth().access_token;
    const request = stkQueryBody(MOCK_CREDS, checkoutRequestId, this.o.now());
    const response = await this.query(request, token);
    if ('errorCode' in response) {
      const desc = String(response.errorMessage);
      return response.errorCode === '500.001.1001'
        ? { kind: 'processing', desc, request, response }
        : { kind: 'error', desc, request, response };
    }
    return {
      kind: 'final',
      resultCode: Number(response.ResultCode),
      resultDesc: response.ResultDesc,
      request,
      response,
    };
  }

  /** POST /mpesa/stkpush/v1/processrequest */
  private async processRequest(body: ReturnType<typeof stkPushBody>, scenario: Scenario, token: string) {
    if (token !== MOCK_TOKEN) throw new Error('mock: bad token');
    const now = this.o.now();
    const merchantRequestId = randomId('mock-mr', 8);
    const checkoutRequestId = randomId('ws_CO_MOCK', 10);
    const deliveries = this.deliveryTimes(scenario, now);
    const callback = await this.callbackBody(scenario, merchantRequestId, checkoutRequestId, body, now);
    const callbackPath = new URL(body.CallBackURL).pathname;
    const stmts = [
      this.o.db
        .prepare(
          'INSERT INTO mock_stk (checkout_request_id, merchant_request_id, scenario, amount, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .bind(checkoutRequestId, merchantRequestId, scenario, body.Amount, now),
      ...deliveries.map((at) =>
        this.o.db
          .prepare(
            'INSERT INTO mock_outbox (checkout_request_id, deliver_at, url_path, body) VALUES (?, ?, ?, ?)',
          )
          .bind(checkoutRequestId, at, callbackPath, JSON.stringify(callback)),
      ),
    ];
    await this.o.db.batch(stmts);
    return {
      MerchantRequestID: merchantRequestId,
      CheckoutRequestID: checkoutRequestId,
      ResponseCode: '0',
      ResponseDescription: 'Success. Request accepted for processing',
      CustomerMessage: 'Success. Request accepted for processing',
    };
  }

  /** POST /mpesa/stkpushquery/v1/query */
  private async query(body: ReturnType<typeof stkQueryBody>, token: string) {
    if (token !== MOCK_TOKEN) throw new Error('mock: bad token');
    const row = await this.o.db
      .prepare('SELECT * FROM mock_stk WHERE checkout_request_id = ?')
      .bind(body.CheckoutRequestID)
      .first<MockStkRow>();
    if (!row) {
      return {
        requestId: 'mock',
        errorCode: '400.002.02',
        errorMessage: 'Bad Request - Invalid CheckoutRequestID',
      };
    }
    const r = mockQueryOutcome(row.scenario, this.o.now() - row.created_at, this.o);
    if (r === 'processing') {
      return {
        requestId: 'mock',
        errorCode: '500.001.1001',
        errorMessage: 'The transaction is being processed',
      };
    }
    return {
      ResponseCode: '0',
      ResponseDescription: 'The service request has been accepted successfully',
      MerchantRequestID: row.merchant_request_id,
      CheckoutRequestID: row.checkout_request_id,
      ResultCode: String(r.code),
      ResultDesc: r.desc,
    };
  }

  private deliveryTimes(scenario: Scenario, now: number): number[] {
    const d = this.o.callbackDelayMs;
    switch (scenario) {
      case 'timeout_no_callback':
        return [];
      case 'duplicate_callback':
        return [now + d, now + d + 1000];
      case 'late_success':
        return [now + this.o.timeoutMs + LATE_SUCCESS_AFTER_DEADLINE_MS];
      default:
        return [now + d];
    }
  }

  private async callbackBody(
    scenario: Scenario,
    merchantRequestId: string,
    checkoutRequestId: string,
    push: ReturnType<typeof stkPushBody>,
    now: number,
  ) {
    const r = RESULT[scenario];
    const stkCallback: Record<string, unknown> = {
      MerchantRequestID: merchantRequestId,
      CheckoutRequestID: checkoutRequestId,
      ResultCode: r.code,
      ResultDesc: r.desc,
    };
    if (r.code === 0) {
      const receipt = `MOCK${(await sha256Hex(checkoutRequestId)).slice(0, 6).toUpperCase()}`;
      stkCallback.CallbackMetadata = {
        Item: [
          { Name: 'Amount', Value: push.Amount },
          { Name: 'MpesaReceiptNumber', Value: receipt },
          { Name: 'TransactionDate', Value: Number(nairobiTimestamp(now)) },
          { Name: 'PhoneNumber', Value: Number(push.PhoneNumber) },
        ],
      };
    }
    return { Body: { stkCallback } };
  }
}

/** What the simulated STK Query says for a scenario at a given age. Pure. */
export function mockQueryOutcome(
  scenario: Scenario,
  elapsedMs: number,
  o: { callbackDelayMs: number; timeoutMs: number },
): 'processing' | { code: number; desc: string } {
  switch (scenario) {
    case 'timeout_no_callback':
      return elapsedMs < MOCK_PROMPT_EXPIRY_MS ? 'processing' : RESULT.timeout_no_callback;
    case 'late_success':
      return elapsedMs < o.timeoutMs + LATE_SUCCESS_AFTER_DEADLINE_MS ? 'processing' : RESULT.late_success;
    case 'callback_then_query_disagree':
      return elapsedMs < o.callbackDelayMs ? 'processing' : RESULT.insufficient_funds;
    default:
      return elapsedMs < o.callbackDelayMs ? 'processing' : RESULT[scenario];
  }
}

/**
 * Delivers due mock callbacks. Each row is claimed with DELETE ... RETURNING before it is
 * sent, so concurrent flushes cannot double-send, and the phone number inside the body
 * does not outlive delivery.
 */
export async function flushMockOutbox(
  db: D1Database,
  now: number,
  deliver: (path: string, body: string) => Promise<void>,
  limit = 10,
): Promise<number> {
  const due = await db
    .prepare('SELECT id FROM mock_outbox WHERE deliver_at <= ? ORDER BY deliver_at, id LIMIT ?')
    .bind(now, limit)
    .all<{ id: number }>();
  let sent = 0;
  for (const { id } of due.results) {
    const row = await db
      .prepare('DELETE FROM mock_outbox WHERE id = ? RETURNING url_path, body')
      .bind(id)
      .first<{ url_path: string; body: string }>();
    if (!row) continue;
    await deliver(row.url_path, row.body);
    sent++;
  }
  return sent;
}

/** Next pending mock delivery time, if any (used by the live demo to schedule a flush). */
export async function nextMockDelivery(db: D1Database): Promise<number | null> {
  const r = await db.prepare('SELECT MIN(deliver_at) AS t FROM mock_outbox').first<{ t: number | null }>();
  return r?.t ?? null;
}
