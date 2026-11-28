// Inspector UI. Vanilla JS, no third-party requests. All API data is rendered with
// textContent, never innerHTML.

const $ = (id) => document.getElementById(id);

const SCENARIO_HELP = {
  success: 'The customer approves. Callback says success; the STK Query agrees.',
  insufficient_funds: 'Daraja returns ResultCode 1. The payment fails.',
  wrong_pin: 'Daraja returns ResultCode 2001. The payment fails.',
  cancelled_by_user: 'The customer dismisses the prompt: ResultCode 1032.',
  timeout_no_callback: 'No callback ever arrives. After 60 s the STK Query reports 1037 (timed out).',
  duplicate_callback: 'The same success callback is delivered twice. The second is acknowledged and ignored.',
  late_success:
    'No result before the gateway deadline, so it times out. Then a success callback arrives: flagged for review, never silently accepted. Takes about 2 minutes.',
  callback_then_query_disagree:
    'The callback says success but the STK Query says failed. The gateway trusts the query and flags it.',
};

const MAIN_PATH = ['created', 'requested', 'pending'];
const ENDINGS = ['succeeded', 'failed', 'cancelled', 'timed_out', 'needs_review'];
const STATUS_TEXT = {
  pending: 'Waiting for the customer',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled by the customer',
  timed_out: 'Timed out',
  needs_review: 'Needs review',
};
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'timed_out', 'needs_review']);

const state = {
  config: null,
  key: null,
  currentId: null,
  timer: null,
  delay: 1000,
  seenEvents: 0,
  pendingSubmit: null,
};

async function api(path, init = {}) {
  const headers = new Headers(init.headers || {});
  if (state.key) headers.set('Authorization', `Bearer ${state.key}`);
  if (init.body) headers.set('Content-Type', 'application/json');
  const res = await fetch(path, { ...init, headers });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(body?.error?.message || `HTTP ${res.status}`);
    err.status = res.status;
    err.field = body?.error?.field;
    err.retryAfter = res.headers.get('Retry-After');
    throw err;
  }
  return body.data;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children) if (c) node.append(c);
  return node;
}

function badgeClass(status) {
  if (status === 'succeeded') return 'badge ok';
  if (status === 'failed' || status === 'cancelled' || status === 'timed_out') return 'badge bad';
  if (status === 'needs_review') return 'badge warn';
  return 'badge';
}

function fmtTime(iso) {
  return new Date(iso).toLocaleTimeString('en-GB', { hour12: false });
}

// ---- config -----------------------------------------------------------------

/**
 * In sandbox mode the gateway talks to Safaricom's real sandbox, and its prompts have been seen to reach a real
 * phone. So: no pre-filled phone number (a valid-looking number could belong to a stranger), a small default
 * amount, and wording that says so. In mock mode nothing leaves this server and the defaults stay.
 */
function applySandboxWarnings() {
  const banner = document.querySelector('.banner strong');
  if (banner) {
    banner.textContent =
      'Safaricom sandbox. A prompt can reach a real phone: use only your own number. This gateway has no production mode.';
  }
  $('mode-note').textContent =
    "This instance talks to Safaricom's sandbox. A prompt can reach a real phone, so enter only a number you own. Two sandbox payments have been completed with a PIN (KES 1 each, the owner's own numbers); what a sandbox success does to a real wallet has not been checked.";
  const phone = $('phone');
  phone.value = '';
  phone.placeholder = '07XXXXXXXX (your own number)';
  const label = document.querySelector('label[for="phone"]');
  if (label) label.textContent = 'Your own Safaricom number';
  $('amount').value = '1';
}

async function loadConfig() {
  const cfg = await api('/v1/config');
  state.config = cfg;
  state.key = cfg.demo_publishable_key;
  $('cfg-mode').textContent = cfg.mode === 'mock' ? 'mock (simulated Daraja)' : 'Daraja sandbox';
  $('cfg-amount').textContent = `1 to ${cfg.limits.publishable_key_max_amount.toLocaleString('en-KE')} KES`;
  $('cfg-timeout').textContent = `${cfg.timeouts.payment_timeout_seconds} s`;
  $('cfg-rate').textContent = `${cfg.limits.payments_per_ip_per_minute}/min per address`;
  $('amount').max = String(cfg.limits.publishable_key_max_amount);
  const select = $('scenario');
  if (cfg.mode === 'mock') {
    for (const s of cfg.scenarios) select.append(el('option', { value: s, text: s.replace(/_/g, ' ') }));
    select.addEventListener('change', () => {
      $('scenario-hint').textContent = SCENARIO_HELP[select.value] || '';
    });
    $('scenario-hint').textContent = SCENARIO_HELP[select.value] || '';
  } else {
    $('scenario-field').hidden = true;
    applySandboxWarnings();
  }
  if (!state.key) {
    showFormError('This deployment has no demo key configured.');
    $('pay-btn').disabled = true;
  }
}

// ---- start a payment --------------------------------------------------------

function showFormError(msg) {
  const e = $('form-error');
  e.textContent = msg;
  e.hidden = !msg;
}

async function onSubmit(ev) {
  ev.preventDefault();
  showFormError('');
  const amount = Number($('amount').value);
  const body = {
    amount,
    phone: $('phone').value.trim(),
    reference: `demo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
  };
  if (state.config?.mode === 'mock') body.scenario = $('scenario').value;
  // Reuse the Idempotency-Key if the previous attempt with the same input failed in transit.
  const sig = JSON.stringify([body.amount, body.phone, body.scenario]);
  if (!state.pendingSubmit || state.pendingSubmit.sig !== sig) {
    state.pendingSubmit = { sig, key: crypto.randomUUID(), reference: body.reference };
  }
  body.reference = state.pendingSubmit.reference;
  const btn = $('pay-btn');
  btn.disabled = true;
  try {
    const p = await api('/v1/payments', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Idempotency-Key': state.pendingSubmit.key },
    });
    state.pendingSubmit = null;
    watch(p.id);
    loadRecent();
  } catch (e) {
    if (e.status && e.status < 500) state.pendingSubmit = null;
    let msg = e.message;
    if (e.status === 429 && e.retryAfter) msg += ` Try again in ${e.retryAfter} s.`;
    showFormError(msg);
    if (e.field && $(e.field)) $(e.field).focus();
  } finally {
    btn.disabled = false;
  }
}

// ---- live timeline ----------------------------------------------------------

function watch(id) {
  state.currentId = id;
  state.delay = 1000;
  state.seenEvents = 0;
  $('timeline').replaceChildren();
  $('live').hidden = false;
  $('live-empty').hidden = true;
  $('refresh-btn').disabled = false;
  schedule(0);
}

function schedule(ms) {
  clearTimeout(state.timer);
  state.timer = setTimeout(poll, ms);
}

async function poll() {
  const id = state.currentId;
  if (!id) return;
  if (document.hidden) return schedule(2000);
  try {
    // Payment first (in mock mode this read brings it up to date), then its timeline.
    const p = await api(`/v1/payments/${id}`);
    const events = await api(`/v1/payments/${id}/events`);
    if (id !== state.currentId) return;
    render(p, events);
    const age = Date.now() - Date.parse(p.created_at);
    if (!TERMINAL.has(p.status)) {
      state.delay = 1000;
    } else if (p.status === 'timed_out' && age < 4 * 60_000) {
      // A late success can still arrive: keep watching, more slowly.
      state.delay = Math.min(state.delay * 1.5, 5000);
    } else {
      state.delay = Math.min(state.delay * 2, 15000);
      if (age > 5 * 60_000) return; // stop polling settled, old payments
    }
  } catch {
    state.delay = Math.min(state.delay * 2, 15000);
  }
  schedule(state.delay);
}

function render(p, events) {
  const status = STATUS_TEXT[p.status] || p.status;
  const line = $('status-line');
  const text = `${p.reference}: ${status}${p.flags.length ? ` (${p.flags.join(', ')})` : ''}`;
  if (line.textContent !== text) line.textContent = text;

  // State machine position, from the state_changed events.
  const visited = new Set(events.filter((e) => e.to_state).map((e) => e.to_state));
  const current = [...events].reverse().find((e) => e.to_state)?.to_state;
  const machine = $('machine');
  machine.replaceChildren();
  const add = (s) => {
    const li = el('li', { text: s.replace('_', ' ') });
    if (visited.has(s)) li.classList.add('visited');
    if (s === current) li.setAttribute('aria-current', 'step');
    machine.append(li);
  };
  MAIN_PATH.forEach((s) => {
    add(s);
    machine.append(el('li', { class: 'sep', 'aria-hidden': 'true', text: '→' }));
  });
  ENDINGS.forEach(add);

  const summary = $('summary');
  summary.replaceChildren();
  const rows = [
    ['Status', el('span', { class: badgeClass(p.status), text: p.status })],
    ['Amount', `${p.amount.toLocaleString('en-KE')} KES`],
    ['Phone', p.phone_masked],
    ['Payment id', p.id],
    ['CheckoutRequestID', p.checkout_request_id || '-'],
    ['Result', p.result_code !== undefined ? `${p.result_code} ${p.result_desc || ''}` : '-'],
    ['Receipt', p.mpesa_receipt || '-'],
    ['Expires', fmtTime(p.expires_at)],
  ];
  for (const [k, v] of rows)
    summary.append(
      el('dt', { text: k }),
      el('dd', {}, typeof v === 'string' ? document.createTextNode(v) : v),
    );

  const list = $('timeline');
  for (let i = state.seenEvents; i < events.length; i++) {
    const e = events[i];
    const li = el(
      'li',
      { class: i >= state.seenEvents && state.seenEvents > 0 ? 'new' : '' },
      el(
        'div',
        { class: 'meta' },
        el('time', { datetime: e.at, text: fmtTime(e.at) }),
        el('span', { class: 'badge', text: e.kind }),
      ),
      el('p', { text: e.summary }),
    );
    if (e.detail && Object.keys(e.detail).length) {
      li.append(
        el(
          'details',
          {},
          el('summary', { text: 'Show JSON (redacted)' }),
          el('pre', { tabindex: '0', text: JSON.stringify(e.detail, null, 2) }),
        ),
      );
    }
    list.append(li);
  }
  state.seenEvents = events.length;
  if (TERMINAL.has(p.status)) {
    loadReconciliation();
    loadRecent();
  }
}

async function refreshNow() {
  if (!state.currentId) return;
  const btn = $('refresh-btn');
  btn.disabled = true;
  try {
    await api(`/v1/payments/${state.currentId}/refresh`, { method: 'POST' });
  } catch (e) {
    $('status-line').textContent = e.status === 429 ? 'Just asked; try again in a few seconds.' : e.message;
  } finally {
    btn.disabled = false;
    schedule(0);
  }
}

// ---- recent + reconciliation ------------------------------------------------

async function loadRecent() {
  const ul = $('recent');
  try {
    const data = await api('/v1/payments?limit=8');
    ul.replaceChildren();
    if (!data.items.length) ul.append(el('li', { class: 'muted', text: 'None yet.' }));
    for (const p of data.items) {
      const b = el(
        'button',
        { type: 'button', class: 'linklike', 'aria-label': `Inspect ${p.reference}, ${p.status}` },
        el('span', { class: badgeClass(p.status), text: p.status }),
        el('span', { class: 'ref', text: p.reference }),
        el('span', { class: 'muted', text: `${p.amount} KES` }),
      );
      b.addEventListener('click', () => watch(p.id));
      ul.append(el('li', {}, b));
    }
  } catch (e) {
    ul.replaceChildren(el('li', { class: 'error', text: e.message }));
  }
}

function nairobiToday() {
  return new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
}

let recInFlight = false;
async function loadReconciliation() {
  if (recInFlight) return;
  recInFlight = true;
  const date = nairobiToday();
  $('rec-date').textContent = `${date} (Nairobi)`;
  try {
    const r = await api(`/v1/reconciliation?date=${date}`);
    const l = r.ledger;
    $('rec-ledger').textContent = l.balanced
      ? `Ledger balances: debits ${(l.day.debit_cents / 100).toLocaleString('en-KE')} KES = credits ${(l.day.credit_cents / 100).toLocaleString('en-KE')} KES. Every succeeded payment has exactly one posting.`
      : 'Ledger does NOT balance. See exceptions.';
    const body = $('rec-body');
    body.replaceChildren();
    for (const [s, v] of Object.entries(r.by_status)) {
      body.append(
        el(
          'tr',
          {},
          el('th', { scope: 'row' }, el('span', { class: badgeClass(s), text: s })),
          el('td', { class: 'num', text: String(v.count) }),
          el('td', { class: 'num', text: v.amount_kes.toLocaleString('en-KE') }),
        ),
      );
    }
    body.append(
      el(
        'tr',
        {},
        el('th', { scope: 'row', text: 'Total' }),
        el('td', { class: 'num', text: String(r.totals.count) }),
        el('td', { class: 'num', text: r.totals.amount_kes.toLocaleString('en-KE') }),
      ),
    );
    const ex = $('rec-exceptions');
    ex.replaceChildren();
    if (!r.exceptions.length) ex.append(el('li', { class: 'muted', text: 'No exceptions today.' }));
    for (const x of r.exceptions) {
      const b = el(
        'button',
        { type: 'button', class: 'linklike', 'aria-label': `Inspect ${x.reference}: ${x.type}` },
        el('span', { class: 'badge warn', text: x.type + (x.count ? ` x${x.count}` : '') }),
        el('span', { class: 'ref', text: x.reference }),
        el('span', { class: 'muted', text: `${x.amount} KES, ${x.status}` }),
      );
      b.addEventListener('click', () => watch(x.payment_id));
      ex.append(el('li', {}, b));
    }
  } catch (e) {
    $('rec-ledger').textContent = e.message;
  } finally {
    recInFlight = false;
  }
}

// ---- boot -------------------------------------------------------------------

async function boot() {
  $('pay-form').addEventListener('submit', onSubmit);
  $('refresh-btn').addEventListener('click', refreshNow);
  $('recent-btn').addEventListener('click', loadRecent);
  $('rec-btn').addEventListener('click', loadReconciliation);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.currentId) schedule(0);
  });
  try {
    await loadConfig();
  } catch (e) {
    showFormError(`Could not load configuration: ${e.message}`);
    return;
  }
  loadRecent();
  loadReconciliation();
}

boot();
