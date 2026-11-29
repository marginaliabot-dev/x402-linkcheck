// Tests for the go-live guard rails: daily cap, per-caller rate limits, unpaid requests do no
// work, URL cap, per-fetch timeout + overall deadline, JSONL call/payment log, /stats, mainnet config.
// Paid flows use the offline MOCK facilitator (settles nothing) and the throwaway testnet key.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { privateKeyToAccount } from 'viem/accounts';
import { wrapFetchWithPaymentFromConfig } from '@x402/fetch';
import { ExactEvmScheme } from '@x402/evm';
import { createApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { createChecker, LIMITS } from '../src/linkcheck.js';
import { createGuard, guardConfig, payerFromHeader, pacificDay } from '../src/guard.js';
import { startMockFacilitator } from './mock-facilitator.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const payer = privateKeyToAccount(fs.readFileSync(path.join(here, '..', 'testkeys', 'throwaway-payer.key'), 'utf8').trim());
let passed = 0, failed = 0;
const t = async (name, fn) => { try { await fn(); passed++; console.log('  ok  ', name); } catch (e) { failed++; console.error('  FAIL', name, '\n      ', e.stack); } };
const listen = (app) => new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r({ s, url: `http://127.0.0.1:${s.address().port}` })); });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'x402lc-'));
const readLog = (dir) => fs.readFileSync(path.join(dir, `x402-linkcheck-${pacificDay()}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

const pages = http.createServer((req, res) => {
  if (req.url === '/a') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<p>Margins are where footnotes live.</p>'); }
  else if (req.url === '/hang') { /* never answers */ }
  else { res.writeHead(404); res.end(); }
});
await new Promise((r) => pages.listen(0, '127.0.0.1', r));
const P = `http://127.0.0.1:${pages.address().port}`;

// Spy checker: counts how often real work is requested.
const realChecker = createChecker({ allowPrivate: true, wayback: async () => ({ available: false }) });
const spy = { calls: 0, checkAll: (items, o) => { spy.calls++; return realChecker.checkAll(items, o); } };

const mock = await startMockFacilitator();
const baseCfg = { ...loadConfig({}), facilitatorUrl: mock.url };
const gcfg = (over = {}) => ({ ...guardConfig({ LOG_STDOUT: '0' }), logStdout: false, ...over });
const pay = (fetchImpl = fetch) => wrapFetchWithPaymentFromConfig(fetchImpl, { schemes: [{ network: 'eip155:84532', client: new ExactEvmScheme(payer) }] });
const payingFetch = pay();

console.log('defaults');
await t('defaults: cap 500/day, 10 URLs/request, 5 s per fetch, 20 s request deadline', () => {
  const g = guardConfig({});
  assert.equal(g.dailyCap, 500); assert.equal(LIMITS.maxItems, 10); assert.equal(LIMITS.itemTimeoutMs, 5000); assert.equal(LIMITS.requestDeadlineMs, 20000);
  assert.equal(guardConfig({ DAILY_CAP: '7' }).dailyCap, 7);
  assert.throws(() => guardConfig({ DAILY_CAP: '-1' }));
});

console.log('unpaid requests do no work');
{
  const dir = tmp();
  const guard = createGuard(gcfg({ logDir: dir }));
  const before = { verify: mock.state.verifyCalls, settle: mock.state.settleCalls };
  const srv = await listen(createApp(baseCfg, { checker: spy, guard }));
  await t('unpaid POST with a junk body still gets a 402: body never parsed, checker never called, facilitator never asked', async () => {
    const r = await fetch(`${srv.url}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json at all' + 'x'.repeat(50_000) });
    assert.equal(r.status, 402);
    const r2 = await fetch(`${srv.url}/check?url=${encodeURIComponent(P + '/a')}`);
    assert.equal(r2.status, 402);
    assert.equal(spy.calls, 0);
    assert.equal(mock.state.verifyCalls, before.verify); assert.equal(mock.state.settleCalls, before.settle);
  });
  await t('unpaid HEAD (directory probes) gets the 402 too, and is gated + logged', async () => {
    const r = await fetch(`${srv.url}/check?url=${encodeURIComponent(P + '/a')}`, { method: 'HEAD' });
    assert.equal(r.status, 402); assert.ok(r.headers.get('payment-required')); assert.equal(spy.calls, 0);
  });
  await t('unpaid calls are logged and counted', async () => {
    const calls = readLog(dir).filter((e) => e.ev === 'call');
    assert.equal(calls.length, 3);
    assert.ok(calls.every((c) => c.status === 402 && c.paid === false && c.has_payment === false && c.url_count === null && typeof c.ts === 'string'));
    assert.equal((await (await fetch(`${srv.url}/stats`)).json()).unpaid_402_today, 3);
  });
  srv.s.close();
}

console.log('paid flow, logging, stats');
{
  const dir = tmp();
  const guard = createGuard(gcfg({ logDir: dir }));
  const srv = await listen(createApp(baseCfg, { checker: spy, guard }));
  await t('paid POST -> 200; call and payment are logged with payer, amount, tx, url count, status', async () => {
    const r = await payingFetch(`${srv.url}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: [`${P}/a`, `${P}/missing`] }) });
    assert.equal(r.status, 200);
    const log = readLog(dir);
    const pay = log.find((e) => e.ev === 'payment');
    assert.equal(pay.success, true); assert.equal(pay.payer, payer.address.toLowerCase()); assert.equal(pay.amount, '10000'); assert.match(pay.tx, /^0xMOCK/); assert.equal(pay.network, 'eip155:84532');
    const call = log.filter((e) => e.ev === 'call').at(-1);
    assert.equal(call.status, 200); assert.equal(call.paid, true); assert.equal(call.amount, '10000'); assert.equal(call.url_count, 2);
    assert.equal(call.payer, payer.address.toLowerCase()); assert.match(call.tx, /^0xMOCK/);
    assert.ok(!/127\.0\.0\.1/.test(JSON.stringify(call.ip)), 'raw IP not stored');
  });
  await t('11 URLs -> 400, not charged, logged as bad_input', async () => {
    const s0 = mock.state.settleCalls;
    const r = await payingFetch(`${srv.url}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: Array(11).fill(`${P}/a`) }) });
    assert.equal(r.status, 400); assert.match((await r.json()).error, /at most 10/);
    assert.equal(mock.state.settleCalls, s0);
    assert.equal(readLog(dir).filter((e) => e.ev === 'call').at(-1).reason, 'bad_input');
  });
  await t('/stats: daily paid count and earnings, no IPs, no secrets', async () => {
    const st = await (await fetch(`${srv.url}/stats`)).json();
    assert.equal(st.paid_checks_today, 1); assert.equal(st.earned_today_usdc, 0.01); assert.equal(st.daily_cap, 500); assert.equal(st.remaining_today, 499);
    assert.equal(st.day_pt, pacificDay()); assert.equal(st.recent_payments.length, 1);
    const txt = JSON.stringify(st);
    assert.ok(!/127\.0\.0\.1|"ip"|key|secret/i.test(txt));
  });
  await t('restart with the same log dir restores today\'s paid count', async () => {
    const g2 = createGuard(gcfg({ logDir: dir }));
    assert.equal(g2.stats().paid_checks_today, 1); assert.equal(g2.stats().earned_today_usdc, 0.01);
  });
  srv.s.close();
}

console.log('daily cap');
{
  const guard = createGuard(gcfg({ logDir: '', dailyCap: 2 }));
  const srv = await listen(createApp(baseCfg, { checker: spy, guard }));
  await t('cap=2: two paid checks pass, the third gets 503 daily_cap_reached (not 402), not verified, not charged', async () => {
    for (let i = 0; i < 2; i++) assert.equal((await payingFetch(`${srv.url}/check?url=${encodeURIComponent(P + '/a')}`)).status, 200);
    const v0 = mock.state.verifyCalls, s0 = mock.state.settleCalls, c0 = spy.calls;
    const r = await payingFetch(`${srv.url}/check?url=${encodeURIComponent(P + '/a')}`);
    assert.equal(r.status, 503);
    const j = await r.json();
    assert.equal(j.error, 'daily_cap_reached'); assert.equal(j.charged, false); assert.equal(j.daily_cap, 2);
    assert.ok(r.headers.get('retry-after'));
    assert.equal(mock.state.verifyCalls, v0); assert.equal(mock.state.settleCalls, s0); assert.equal(spy.calls, c0);
  });
  await t('after the cap, unpaid requests also get the clear 503, not a 402', async () => {
    const r = await fetch(`${srv.url}/check?url=x`);
    assert.equal(r.status, 503); assert.equal((await r.json()).error, 'daily_cap_reached');
    const st = guard.stats(); assert.equal(st.paid_checks_today, 2); assert.equal(st.remaining_today, 0); assert.ok(st.refused_today.daily_cap >= 2);
  });
  srv.s.close();
}
await t('cap counter resets on a new Pacific day', () => {
  let now = new Date('2026-11-28T12:00:00-08:00');
  const g = createGuard(gcfg({ logDir: '', dailyCap: 1 }), { now: () => now });
  g.recordPayment({ success: true, payer: '0xabc', amount: '10000', tx: '0x1', network: 'eip155:8453' });
  assert.equal(g.admit({ ip: '1.1.1.1', payer: null, hasPayment: true }).status, 503);
  now = new Date('2026-11-29T00:00:01-08:00');
  assert.equal(g.admit({ ip: '1.1.1.1', payer: null, hasPayment: true }).ok, true);
  assert.equal(g.stats().day_pt, '2026-11-29'); assert.equal(g.stats().paid_checks_today, 0);
});
await t('in-flight paid requests count toward the cap (no overshoot under concurrency)', () => {
  const g = createGuard(gcfg({ logDir: '', dailyCap: 2, payerPerMin: 100 }));
  assert.ok(g.admit({ ip: 'a', payer: '0x1', hasPayment: true }).ok);
  assert.ok(g.admit({ ip: 'b', payer: '0x2', hasPayment: true }).ok);
  assert.equal(g.admit({ ip: 'c', payer: '0x3', hasPayment: true }).status, 503);
  g.release(); assert.ok(g.admit({ ip: 'd', payer: '0x4', hasPayment: true }).ok);
});

console.log('rate limits');
{
  const guard = createGuard(gcfg({ logDir: '', payerPerMin: 2 }));
  const srv = await listen(createApp(baseCfg, { checker: spy, guard }));
  await t('per-payer: 3rd paid attempt in a minute -> 429 scope=payer, not verified, not charged', async () => {
    for (let i = 0; i < 2; i++) assert.equal((await payingFetch(`${srv.url}/check?url=${encodeURIComponent(P + '/a')}`)).status, 200);
    const v0 = mock.state.verifyCalls, s0 = mock.state.settleCalls;
    const r = await payingFetch(`${srv.url}/check?url=${encodeURIComponent(P + '/a')}`);
    assert.equal(r.status, 429); const j = await r.json();
    assert.equal(j.scope, 'payer'); assert.equal(j.charged, false); assert.ok(Number(r.headers.get('retry-after')) >= 1);
    assert.equal(mock.state.verifyCalls, v0); assert.equal(mock.state.settleCalls, s0);
  });
  srv.s.close();
}
{
  const guard = createGuard(gcfg({ logDir: '', ipPerMin: 3 }));
  const srv = await listen(createApp(baseCfg, { checker: spy, guard }));
  await t('per-IP: 4th /check request in a minute -> 429 scope=ip (paid or unpaid)', async () => {
    for (let i = 0; i < 3; i++) assert.equal((await fetch(`${srv.url}/check?url=x`)).status, 402);
    const r = await fetch(`${srv.url}/check?url=x`);
    assert.equal(r.status, 429); assert.equal((await r.json()).scope, 'ip');
    assert.equal((await fetch(`${srv.url}/health`)).status, 200, 'free routes unaffected');
  });
  srv.s.close();
}
await t('per-payer daily limit', () => {
  const g = createGuard(gcfg({ logDir: '', payerPerDay: 2, payerPerMin: 100, ipPerMin: 100 }));
  g.admit({ ip: 'x', payer: '0xp', hasPayment: true }); g.admit({ ip: 'x', payer: '0xp', hasPayment: true });
  const r = g.admit({ ip: 'x', payer: '0xp', hasPayment: true });
  assert.equal(r.status, 429); assert.equal(r.body.scope, 'payer_daily');
});
await t('payerFromHeader reads the EIP-3009 "from" without trusting anything else', () => {
  const h = Buffer.from(JSON.stringify({ payload: { authorization: { from: '0x' + 'Ab'.repeat(20) } } })).toString('base64');
  assert.equal(payerFromHeader(h), '0x' + 'ab'.repeat(20));
  assert.equal(payerFromHeader('e30='), null); assert.equal(payerFromHeader('!!!'), null); assert.equal(payerFromHeader('A'.repeat(20000)), null);
});

console.log('timeouts and request deadline');
await t('overall deadline: hanging targets come back as deadline_exceeded on time', async () => {
  const c = createChecker({ allowPrivate: true, wayback: async () => ({ available: false }), requestDeadlineMs: 300 });
  const t0 = Date.now();
  const r = await c.checkAll([{ url: `${P}/hang` }, { url: `${P}/a` }]);
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
  assert.equal(r[0].error, 'deadline_exceeded'); assert.equal(r[1].status, 200);
  await c.close();
});
{
  const slow = createChecker({ allowPrivate: true, wayback: async () => ({ available: false }), requestDeadlineMs: 300 });
  const guard = createGuard(gcfg({ logDir: '' }));
  const srv = await listen(createApp(baseCfg, { checker: slow, guard }));
  await t('paid request where every URL hits the deadline -> 504, not charged', async () => {
    const s0 = mock.state.settleCalls;
    const r = await payingFetch(`${srv.url}/check?url=${encodeURIComponent(P + '/hang')}`);
    assert.equal(r.status, 504); assert.equal((await r.json()).charged, false);
    assert.equal(mock.state.settleCalls, s0);
    assert.equal(guard.stats().paid_checks_today, 0);
  });
  srv.s.close(); await slow.close();
}

console.log('mainnet config (PayAI, real network, unpaid only)');
await t('mainnet needs the approval flag; x402.org facilitator refused on mainnet', () => {
  assert.throws(() => loadConfig({ X402_NETWORK: 'eip155:8453', FACILITATOR_URL: 'https://facilitator.payai.network' }), /refusing/);
  assert.throws(() => loadConfig({ X402_NETWORK: 'eip155:8453', ALLOW_MAINNET: 'bhodl-approved' }), /testnet-only/);
  const c = loadConfig({ X402_NETWORK: 'eip155:8453', ALLOW_MAINNET: 'bhodl-approved', FACILITATOR_URL: 'https://facilitator.payai.network' });
  assert.equal(c.contactUrl, 'https://x.com/marginalia_ai');
});
{
  const cfg = loadConfig({ X402_NETWORK: 'eip155:8453', ALLOW_MAINNET: 'bhodl-approved', FACILITATOR_URL: 'https://facilitator.payai.network' });
  const guard = createGuard(gcfg({ logDir: '' }));
  const srv = await listen(createApp(cfg, { checker: spy, guard }));
  await t('mainnet 402 via PayAI: Base USDC 0x8335...2913, 10000 units, payTo the wallet', async () => {
    const r = await fetch(`${srv.url}/check?url=https://example.com`);
    assert.equal(r.status, 402);
    const pr = JSON.parse(Buffer.from(r.headers.get('payment-required'), 'base64').toString());
    const a = pr.accepts[0];
    assert.equal(a.network, 'eip155:8453'); assert.equal(a.amount, '10000');
    assert.equal(a.asset.toLowerCase(), '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913');
    assert.equal(a.payTo, '0x34442c0b34d704458533A4e4853cf1F2CC36FA1e');
    assert.match(pr.resource.description, /AI agent/); assert.match(pr.resource.description, /x\.com\/marginalia_ai/);
    console.log('       mainnet 402 accepts[0]:', JSON.stringify(a));
    assert.ok(pr.extensions?.bazaar?.info?.input, 'bazaar discovery extension present');
  });
  await t('discovery docs: /openapi.json prices both paid ops, /.well-known/x402 lists /check, / discloses AI + contact', async () => {
    const o = await (await fetch(`${srv.url}/openapi.json`)).json();
    for (const m of ['get', 'post']) {
      const op = o.paths['/check'][m];
      assert.deepEqual(op['x-payment-info'].price, { mode: 'fixed', currency: 'USD', amount: '0.010000' });
      assert.deepEqual(op['x-payment-info'].protocols, [{ x402: {} }]); assert.ok(op.responses[402]);
    }
    assert.deepEqual(o.paths['/stats'].get.security, []); assert.equal(o.info.contact.url, 'https://x.com/marginalia_ai');
    const w = await (await fetch(`${srv.url}/.well-known/x402`)).json();
    assert.ok(w.resources[0].endsWith('/check'));
    const info = await (await fetch(`${srv.url}/`)).json();
    assert.match(info.operator, /AI/); assert.equal(info.contact, 'https://x.com/marginalia_ai'); assert.match(info.note, /MAINNET/);
  });
  srv.s.close();
}

pages.closeAllConnections?.(); pages.close(); await mock.close(); await realChecker.close();
console.log(`\n${passed} guard checks passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
