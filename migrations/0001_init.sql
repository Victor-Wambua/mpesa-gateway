-- mpesa-gateway schema. All times are integer milliseconds since the Unix epoch (UTC).
-- Money is integer KES on payments and integer cents in the journal. Never floating point.

CREATE TABLE merchants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  webhook_url TEXT
);

CREATE TABLE api_keys (
  key_hash TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  kind TEXT NOT NULL CHECK (kind IN ('publishable', 'secret')),
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE payments (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  key_kind TEXT NOT NULL CHECK (key_kind IN ('publishable', 'secret')),
  reference TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount BETWEEN 1 AND 150000 AND amount = CAST(amount AS INTEGER)),
  currency TEXT NOT NULL DEFAULT 'KES' CHECK (currency = 'KES'),
  phone_hash TEXT NOT NULL,
  phone_masked TEXT NOT NULL,
  description TEXT,
  scenario TEXT,
  state TEXT NOT NULL CHECK (state IN ('created', 'requested', 'pending', 'succeeded', 'failed', 'cancelled', 'timed_out', 'needs_review')),
  version INTEGER NOT NULL DEFAULT 0,
  result_code INTEGER,
  result_desc TEXT,
  mpesa_receipt TEXT,
  checkout_request_id TEXT UNIQUE,
  merchant_request_id TEXT,
  flags TEXT NOT NULL DEFAULT '[]',
  duplicate_callbacks INTEGER NOT NULL DEFAULT 0,
  awaiting_verification INTEGER NOT NULL DEFAULT 0,
  query_count INTEGER NOT NULL DEFAULT 0,
  last_query_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- At most one in-flight payment per merchant reference.
CREATE UNIQUE INDEX payments_one_inflight_per_reference
  ON payments (merchant_id, reference)
  WHERE state IN ('created', 'requested', 'pending');
CREATE INDEX payments_by_reference ON payments (merchant_id, reference, created_at);
CREATE INDEX payments_by_state ON payments (state, created_at);
CREATE INDEX payments_by_merchant_created ON payments (merchant_id, created_at, id);

CREATE TABLE idempotency_keys (
  merchant_id TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  payment_id TEXT NOT NULL REFERENCES payments(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (merchant_id, idem_key)
);

CREATE TABLE payment_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id TEXT NOT NULL REFERENCES payments(id),
  at INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('request_sent', 'daraja_accepted', 'callback_received', 'query_sent', 'query_result', 'state_changed', 'webhook_sent', 'flagged')),
  summary TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  from_state TEXT,
  to_state TEXT
);
CREATE INDEX payment_events_by_payment ON payment_events (payment_id, id);

-- One row per (CheckoutRequestID, kind). Replays hit the unique constraint and are counted, not processed.
CREATE TABLE callbacks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checkout_request_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payment_id TEXT,
  result_code INTEGER,
  body_redacted TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  UNIQUE (checkout_request_id, kind)
);

-- Append-only double-entry journal.
CREATE TABLE journal_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  posting_id TEXT NOT NULL,
  payment_id TEXT NOT NULL REFERENCES payments(id),
  posting_kind TEXT NOT NULL CHECK (posting_kind IN ('capture')),
  account TEXT NOT NULL CHECK (account IN ('mpesa_clearing', 'merchant_payable')),
  direction TEXT NOT NULL CHECK (direction IN ('debit', 'credit')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents = CAST(amount_cents AS INTEGER)),
  created_at INTEGER NOT NULL,
  UNIQUE (payment_id, posting_kind, direction)
);
CREATE INDEX journal_by_created ON journal_entries (created_at);

CREATE TABLE webhook_deliveries (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL REFERENCES payments(id),
  merchant_id TEXT NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('payment.succeeded', 'payment.failed', 'payment.cancelled', 'payment.timed_out', 'payment.flagged')),
  url TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_status_code INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER,
  UNIQUE (payment_id, event)
);
CREATE INDEX webhook_due ON webhook_deliveries (status, next_attempt_at);

CREATE TABLE rate_limits (
  bucket TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);

CREATE TABLE daraja_tokens (
  id TEXT PRIMARY KEY,
  access_token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Mock Daraja state (mock mode only). Holds no phone numbers except inside an
-- undelivered callback body, which is deleted once delivered.
CREATE TABLE mock_stk (
  checkout_request_id TEXT PRIMARY KEY,
  merchant_request_id TEXT NOT NULL,
  scenario TEXT NOT NULL,
  amount INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE mock_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checkout_request_id TEXT NOT NULL,
  deliver_at INTEGER NOT NULL,
  url_path TEXT NOT NULL,
  body TEXT NOT NULL
);
CREATE INDEX mock_outbox_due ON mock_outbox (deliver_at);

-- Financial and audit tables are append-only.
CREATE TRIGGER journal_no_update BEFORE UPDATE ON journal_entries
BEGIN
  SELECT RAISE(ABORT, 'journal_entries is append-only');
END;
CREATE TRIGGER journal_no_delete BEFORE DELETE ON journal_entries
BEGIN
  SELECT RAISE(ABORT, 'journal_entries is append-only');
END;
CREATE TRIGGER events_no_update BEFORE UPDATE ON payment_events
BEGIN
  SELECT RAISE(ABORT, 'payment_events is append-only');
END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON payment_events
BEGIN
  SELECT RAISE(ABORT, 'payment_events is append-only');
END;
CREATE TRIGGER callbacks_no_update BEFORE UPDATE ON callbacks
BEGIN
  SELECT RAISE(ABORT, 'callbacks is append-only');
END;
CREATE TRIGGER callbacks_no_delete BEFORE DELETE ON callbacks
BEGIN
  SELECT RAISE(ABORT, 'callbacks is append-only');
END;
CREATE TRIGGER payments_no_delete BEFORE DELETE ON payments
BEGIN
  SELECT RAISE(ABORT, 'payments are never deleted');
END;

-- Synthetic demo merchant. The publishable key is browser-safe by design; only its SHA-256 is stored.
INSERT INTO merchants (id, name, webhook_url) VALUES ('m_demo', 'Duka demo merchant (sandbox)', NULL);
INSERT INTO api_keys (key_hash, merchant_id, kind, label, created_at)
VALUES ('d8d4c6163888b7db12ac60eac29688b23e946cec8de47ac856e9d5a195fe2920', 'm_demo', 'publishable', 'Duka demo publishable key', 0);
