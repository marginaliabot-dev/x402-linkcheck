// Guard rails in front of the paywall: daily cap on paid checks, per-caller rate limits,
// structured JSONL call/payment log, and the numbers behind GET /stats.
// Everything here is cheap and in-memory; nothing does network I/O.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const TZ = 'America/Los_Angeles'; // ledger days are Pacific days
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
export const pacificDay = (d = new Date()) => dayFmt.format(d); // YYYY-MM-DD

export function guardConfig(env = process.env) {
  const n = (v, d) => (v === undefined || v === '' ? d : Number(v));
  const g = {
    dailyCap: n(env.DAILY_CAP, 500),               // paid checks per Pacific day, all callers
    ipPerMin: n(env.RATE_IP_PER_MIN, 30),          // any /check request (paid or not) per IP per minute
    payerPerMin: n(env.RATE_PAYER_PER_MIN, 10),    // paid attempts per payer address per minute
    payerPerDay: n(env.RATE_PAYER_PER_DAY, 200),   // paid attempts per payer address per Pacific day
    logDir: env.LOG_DIR ?? 'logs',                 // '' disables the file log (stdout still gets it)
    logStdout: env.LOG_STDOUT !== '0',
  };
  for (const k of ['dailyCap', 'ipPerMin', 'payerPerMin', 'payerPerDay'])
    if (!Number.isInteger(g[k]) || g[k] < 0) throw new Error(`${k} must be a non-negative integer`);
  return g;
}

// Sliding-window counter keyed by caller. Bounded memory.
class Window {
  constructor(limit, ms, maxKeys = 50_000) { this.limit = limit; this.ms = ms; this.maxKeys = maxKeys; this.m = new Map(); }
  hit(key, now = Date.now()) {
    let arr = this.m.get(key);
    if (!arr) {
      if (this.m.size >= this.maxKeys) this.prune(now);
      if (this.m.size >= this.maxKeys) this.m.delete(this.m.keys().next().value);
      arr = []; this.m.set(key, arr);
    }
    while (arr.length && arr[0] <= now - this.ms) arr.shift();
    if (arr.length >= this.limit) return { ok: false, retryAfter: Math.max(1, Math.ceil((arr[0] + this.ms - now) / 1000)) };
    arr.push(now);
    return { ok: true };
  }
  prune(now = Date.now()) { for (const [k, a] of this.m) if (!a.length || a[a.length - 1] <= now - this.ms) this.m.delete(k); }
}

// Pull the payer address out of an x402 payment header without verifying anything.
// Only used for rate limiting and logs; the facilitator does the real verification.
export function payerFromHeader(h) {
  if (typeof h !== 'string' || h.length > 16_384) return null;
  try {
    const j = JSON.parse(Buffer.from(h, 'base64').toString('utf8'));
    const from = j?.payload?.authorization?.from;
    return typeof from === 'string' && /^0x[0-9a-fA-F]{40}$/.test(from) ? from.toLowerCase() : null;
  } catch { return null; }
}

export function decodeSettleHeader(h) {
  if (typeof h !== 'string') return null;
  try { return JSON.parse(Buffer.from(h, 'base64').toString('utf8')); } catch { return null; }
}

export function createGuard(gcfg, { now = () => new Date() } = {}) {
  const salt = crypto.randomBytes(16).toString('hex'); // per process; IPs are never stored raw
  const ipHash = (ip) => crypto.createHash('sha256').update(salt + String(ip)).digest('hex').slice(0, 12);
  const ipWin = new Window(gcfg.ipPerMin, 60_000);
  const payerWin = new Window(gcfg.payerPerMin, 60_000);
  let payerDay = new Window(gcfg.payerPerDay, 86_400_000);

  const startedAt = now().toISOString();
  const total = { paid: 0, earned_units: 0n, unpaid_402: 0, rate_limited: 0, cap_refused: 0, calls: 0, with_payment: 0 };
  let day = { key: pacificDay(now()), paid: 0, earned_units: 0n, unpaid_402: 0, rate_limited: 0, cap_refused: 0, calls: 0, with_payment: 0 };
  let inflight = 0;
  const recent = []; // last 25 payments (public on-chain data only)

  function rollDay() {
    const k = pacificDay(now());
    if (k !== day.key) { day = { key: k, paid: 0, earned_units: 0n, unpaid_402: 0, rate_limited: 0, cap_refused: 0, calls: 0, with_payment: 0 }; payerDay = new Window(gcfg.payerPerDay, 86_400_000); }
  }

  if (gcfg.logDir) fs.mkdirSync(gcfg.logDir, { recursive: true });
  const logFile = () => path.join(gcfg.logDir, `x402-linkcheck-${pacificDay(now())}.jsonl`);
  function log(ev) {
    const line = JSON.stringify({ ts: now().toISOString(), ...ev }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    if (gcfg.logStdout) process.stdout.write(line + '\n');
    if (gcfg.logDir) { try { fs.appendFileSync(logFile(), line + '\n'); } catch { /* disk issues must not break serving */ } }
  }

  // Rebuild today's counters from today's log file, so a plain process restart on a host with
  // a disk keeps the cap. (On an ephemeral-disk host a full restart loses the file; see README.)
  if (gcfg.logDir) {
    try {
      for (const l of fs.readFileSync(logFile(), 'utf8').split('\n')) {
        if (!l) continue;
        const e = JSON.parse(l);
        if (e.ev === 'call') { if (e.has_payment) day.with_payment++; else if (e.status === 402) { day.unpaid_402++; if (!day.unpaid_by_ua) day.unpaid_by_ua = {}; const f = e.ua || 'none'; if (Object.keys(day.unpaid_by_ua).length < 50 || f in day.unpaid_by_ua) day.unpaid_by_ua[f] = (day.unpaid_by_ua[f] || 0) + 1; } }
        if (e.ev === 'payment' && e.success) { day.paid++; day.earned_units += BigInt(e.amount || 0); total.paid++; total.earned_units += BigInt(e.amount || 0); recent.push({ ts: e.ts, payer: e.payer, amount_usdc: Number(e.amount || 0) / 1e6, tx: e.tx }); }
      }
      recent.splice(0, Math.max(0, recent.length - 25));
    } catch { /* no file yet */ }
  }

  // Decide whether a /check request may proceed to the paywall. Never does I/O.
  function admit({ ip, payer, hasPayment }) {
    rollDay();
    day.calls++; total.calls++;
    if (hasPayment) { day.with_payment++; total.with_payment++; }
    const r = ipWin.hit(ipHash(ip));
    if (!r.ok) { day.rate_limited++; total.rate_limited++; return { ok: false, status: 429, retryAfter: r.retryAfter, body: { error: 'rate_limited', scope: 'ip', limit_per_min: gcfg.ipPerMin, retry_after_s: r.retryAfter, charged: false } }; }
    if (day.paid + inflight >= gcfg.dailyCap) {
      day.cap_refused++; total.cap_refused++;
      return { ok: false, status: 503, retryAfter: 3600, body: { error: 'daily_cap_reached', daily_cap: gcfg.dailyCap, day_pt: day.key, message: `This service handles at most ${gcfg.dailyCap} paid checks per day (Pacific time). Try again tomorrow. You were not charged.`, charged: false } };
    }
    if (hasPayment) {
      const key = payer || 'unknown:' + ipHash(ip);
      const a = payerWin.hit(key);
      if (!a.ok) { day.rate_limited++; total.rate_limited++; return { ok: false, status: 429, retryAfter: a.retryAfter, body: { error: 'rate_limited', scope: 'payer', limit_per_min: gcfg.payerPerMin, retry_after_s: a.retryAfter, charged: false } }; }
      const d = payerDay.hit(key);
      if (!d.ok) { day.rate_limited++; total.rate_limited++; return { ok: false, status: 429, retryAfter: 3600, body: { error: 'rate_limited', scope: 'payer_daily', limit_per_day: gcfg.payerPerDay, charged: false } }; }
      inflight++;
      return { ok: true, reserved: true };
    }
    return { ok: true, reserved: false };
  }

  function release() { if (inflight > 0) inflight--; }

  function recordPayment({ payer, amount, tx, network, success, reason }) {
    rollDay();
    log({ ev: 'payment', success: !!success, payer, amount: String(amount ?? ''), tx: tx || null, network, reason: reason || undefined });
    if (!success) return;
    const units = BigInt(amount || 0);
    day.paid++; day.earned_units += units; total.paid++; total.earned_units += units;
    recent.push({ ts: now().toISOString(), payer, amount_usdc: Number(units) / 1e6, tx });
    if (recent.length > 25) recent.shift();
  }

  // Coarse caller family for unpaid 402s (first product token of the user-agent, max 40 chars),
  // so the public /stats can tell directory probes from would-be buyers. No IPs, no full UA strings.
  const uaFamily = (ua) => (String(ua || 'none').trim().split(/[\s;(]/)[0] || 'none').replace(/[^\w.\/-]/g, '').slice(0, 40) || 'none';
  function recordUnpaid(ua) {
    rollDay(); day.unpaid_402++; total.unpaid_402++;
    const f = uaFamily(ua);
    if (!day.unpaid_by_ua) day.unpaid_by_ua = {};
    if (Object.keys(day.unpaid_by_ua).length < 50 || f in day.unpaid_by_ua) day.unpaid_by_ua[f] = (day.unpaid_by_ua[f] || 0) + 1;
  }

  function stats() {
    rollDay();
    const usd = (u) => Number(u) / 1e6;
    return {
      day_pt: day.key,
      paid_checks_today: day.paid,
      daily_cap: gcfg.dailyCap,
      remaining_today: Math.max(0, gcfg.dailyCap - day.paid - inflight),
      earned_today_usdc: usd(day.earned_units),
      unpaid_402_today: day.unpaid_402,
      unpaid_402_by_client_today: { ...(day.unpaid_by_ua || {}) },
      requests_with_payment_today: day.with_payment,
      refused_today: { rate_limited: day.rate_limited, daily_cap: day.cap_refused },
      since_process_start: { started_at: startedAt, paid_checks: total.paid, earned_usdc: usd(total.earned_units), unpaid_402: total.unpaid_402, requests_with_payment: total.with_payment, calls: total.calls },
      recent_payments: recent.slice().reverse(),
      limits: { per_ip_per_min: gcfg.ipPerMin, per_payer_per_min: gcfg.payerPerMin, per_payer_per_day: gcfg.payerPerDay },
      note: 'Counts come from this process plus today\'s log file. The on-chain record (USDC transfers to payTo on Base) is the source of truth.',
    };
  }

  return { admit, release, recordPayment, recordUnpaid, stats, log, ipHash, uaFamily };
}
