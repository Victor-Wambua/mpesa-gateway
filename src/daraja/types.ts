import type { Scenario } from '../core/validate';

/**
 * The only surface the gateway uses to talk to Daraja. The mock and the sandbox
 * client both implement it, so every test exercises the real gateway logic.
 *
 * `request`/`response` are the raw bodies exchanged. They may contain secrets and
 * full phone numbers: the gateway always passes them through redact() before
 * storing or returning them.
 */
export interface StkPushInput {
  amount: number;
  phone: string;
  reference: string;
  description: string;
  callbackUrl: string;
  scenario: Scenario | null;
}

export type StkPushResult =
  | {
      kind: 'accepted';
      merchantRequestId: string;
      checkoutRequestId: string;
      request: unknown;
      response: unknown;
    }
  | { kind: 'rejected'; desc: string; request: unknown; response: unknown }
  | { kind: 'unknown'; desc: string; request: unknown };

export type StkQueryResult =
  | { kind: 'final'; resultCode: number; resultDesc: string; request: unknown; response: unknown }
  | { kind: 'processing'; desc: string; request: unknown; response: unknown }
  | { kind: 'error'; desc: string; request: unknown; response?: unknown };

export interface DarajaClient {
  readonly mode: 'mock' | 'sandbox';
  stkPush(input: StkPushInput): Promise<StkPushResult>;
  stkQuery(checkoutRequestId: string): Promise<StkQueryResult>;
}
