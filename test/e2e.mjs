// End-to-end tests for the x402 flow on Base Sepolia (eip155:84532).
//   Part 1  REAL facilitator (https://x402.org/facilitator): unpaid requests get a spec-correct 402.
//   Part 2  MOCK facilitator (test/mock-facilitator.mjs, offline, settles nothing): full paid round trip
//           with the official @x402/fetch client and a throwaway key from testkeys/.
//   Part 3  REAL facilitator with a signed payment from the (unfunded) throwaway key: expect a rejection
//           for insufficient funds. Proves the real facilitator is reached and really verifies.
// No mainnet. No real-wallet key is ever read. Throwaway key never printed.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { privateKeyToAccount } from 'viem/accounts';
import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from '@x402/fetch';
import { ExactEvmScheme } from '@x402/evm';
import { createApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { createChecker } from '../src/linkcheck.js';
import { startMockFacilitator } from './mock-facilitator.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const keyFile = path.join(here, '..', 'testkeys', 'throwaway-payer.key');
if (!fs.existsSync(keyFile)) { console.error('run: npm run make-test-key'); process.exit(2); }
const payer = privateKeyToAccount(fs.readFileSync(keyFile, 'utf8').trim());

const USDC_BASE_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const WALLET = '0x34442c0b34d704458533A4e4853cf1F2CC36FA1e';
let passed = 0, failed = 0;
const t = async (name, fn) => { try { await fn(); passed++; console.log('  ok  ', name); } catch (e) { failed++; process.exitCode = 1; console.error('  FAIL', name, '\n      ', e.message); } };
const listen = (app) => new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r({ s, url: `http://127.0.0.1:${s.address().port}` })); });
const decode = (h) => JSON.parse(Buffer.from(h, 'base64').toString('utf8'));

// Local page fixtures for the checker (private targets allowed ONLY for this injected test checker)
const pages = http.createServer((req, res) => {
  if (req.url === '/a') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<p>Margins are where footnotes live.</p>'); }
  else if (req.url === '/r') { res.writeHead(301, { location: '/a' }); res.end(); }
  else { res.writeHead(404); res.end(); }
});
await new Promise((r) => pages.listen(0, '127.0.0.1', r));
const P = `http://127.0.0.1:${pages.address().port}`;
const testChecker = createChecker({ allowPrivate: true, wayback: async (u) => ({ available: u.endsWith('/a'), ...(u.endsWith('/a') ? { snapshot_url: 'http://web.archive.org/web/1/x', timestamp: '20260101000000' } : {}) }) });

const baseCfg = loadConfig({});
console.log(`config: network=${baseCfg.network} price=${baseCfg.price} payTo=${baseCfg.payTo}`);
await t('mainnet is refused without approval flag', () => {
  assert.throws(() => loadConfig({ X402_NETWORK: 'eip155:8453' }), /refusing to run/);
});

// ---------------- Part 1: real facilitator, unpaid ----------------
console.log('\nPart 1: REAL facilitator https://x402.org/facilitator, unpaid requests');
await t('real facilitator advertises exact on eip155:84532', async () => {
  const j = await (await fetch('https://x402.org/facilitator/supported')).json();
  assert.ok(j.kinds.some((k) => k.scheme === 'exact' && k.network === 'eip155:84532' && k.x402Version === 2));
});
const real = await listen(createApp(baseCfg, { checker: testChecker }));
for (const [method, opts] of [['POST', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: ['https://example.com'] }) }], ['GET', {}]]) {
  await t(`${method} /check without payment -> spec-correct 402`, async () => {
    const r = await fetch(`${real.url}/check${method === 'GET' ? '?url=https://example.com' : ''}`, opts);
    assert.equal(r.status, 402);
    const h = r.headers.get('payment-required');
    assert.ok(h, 'PAYMENT-REQUIRED header present');
    const pr = decode(h);
    assert.equal(pr.x402Version, 2);
    assert.equal(pr.accepts.length, 1);
    const a = pr.accepts[0];
    assert.equal(a.scheme, 'exact');
    assert.equal(a.network, 'eip155:84532');
    assert.equal(a.amount, '10000', '$0.01 = 10000 base units of a 6-decimal token');
    assert.equal(a.asset.toLowerCase(), USDC_BASE_SEPOLIA.toLowerCase());
    assert.equal(a.payTo.toLowerCase(), WALLET.toLowerCase());
    assert.deepEqual([a.extra?.name, a.extra?.version], ['USDC', '2']);
    assert.ok(a.maxTimeoutSeconds > 0);
    assert.ok(pr.resource?.url?.endsWith('/check') || pr.resource?.url?.includes('/check'));
    if (method === 'POST') console.log('       402 body:', JSON.stringify(pr.accepts[0]));
  });
}
await t('free routes are not paywalled and say they are an AI on testnet', async () => {
  const info = await (await fetch(`${real.url}/`)).json();
  assert.equal(info.network, 'eip155:84532'); assert.equal(info.price, '$0.01'); assert.match(info.operator, /automated AI/);
  assert.equal((await fetch(`${real.url}/health`)).status, 200);
});

// ---------------- Part 2: mock facilitator, full paid round trip ----------------
console.log('\nPart 2: MOCK facilitator (offline; verifies the EIP-3009 signature, settles nothing)');
const mock = await startMockFacilitator();
const mocked = await listen(createApp({ ...baseCfg, facilitatorUrl: mock.url }, { checker: testChecker }));
let lastPaymentHeader = null;
const capturingFetch = async (input, init) => { const h = new Headers(init?.headers || (input instanceof Request ? input.headers : {})); if (h.get('payment-signature')) lastPaymentHeader = h.get('payment-signature'); return fetch(input, init); };
const payingFetch = wrapFetchWithPaymentFromConfig(capturingFetch, { schemes: [{ network: 'eip155:84532', client: new ExactEvmScheme(payer) }] });

await t('POST /check paid with official client -> 200, checks every item', async () => {
  const r = await payingFetch(`${mocked.url}/check`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items: [{ url: `${P}/a`, quote: 'footnotes live' }, { url: `${P}/r`, quote: 'nothing like this' }, `${P}/missing`, 'not a url'] }) });
  assert.equal(r.status, 200);
  const settle = decodePaymentResponseHeader(r.headers.get('payment-response'));
  assert.equal(settle.success, true); assert.match(settle.transaction, /^0xMOCK/);
  const j = await r.json();
  assert.equal(j.count, 4);
  const [a, red, miss, bad] = j.results;
  assert.equal(a.status, 200); assert.equal(a.quote.found, true); assert.equal(a.wayback.available, true);
  assert.equal(red.redirects.length, 1); assert.equal(red.final_url, `${P}/a`); assert.equal(red.quote.found, false);
  assert.equal(miss.status, 404); assert.equal(miss.wayback.available, false);
  assert.equal(bad.error, 'invalid_url');
  console.log('       result[0]:', JSON.stringify(a));
});
await t('mock facilitator saw exactly one settle: 10000 units to payTo', () => {
  assert.equal(mock.state.settleCalls, 1);
  assert.equal(mock.state.settled[0].value, '10000');
  assert.equal(mock.state.settled[0].to.toLowerCase(), WALLET.toLowerCase());
  assert.equal(mock.state.settled[0].payer.toLowerCase(), payer.address.toLowerCase());
});
await t('GET /check?url=&quote= paid -> 200 and a second, separate settle', async () => {
  const r = await payingFetch(`${mocked.url}/check?url=${encodeURIComponent(P + '/a')}&quote=${encodeURIComponent('Margins are where')}`);
  assert.equal(r.status, 200); assert.equal((await r.json()).results[0].quote.found, true);
  assert.equal(mock.state.settleCalls, 2);
});
await t('paid but invalid input -> 400 and NOT charged', async () => {
  const before = mock.state.settleCalls;
  const r = await payingFetch(`${mocked.url}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: [] }) });
  assert.equal(r.status, 400);
  assert.equal(mock.state.settleCalls, before, 'no settlement on a 4xx');
});
await t('replaying an already-settled payment is rejected', async () => {
  assert.ok(lastPaymentHeader, 'captured a payment header');
  // Re-send the payment from the 400 test? That one was never settled. Settle a fresh one, then replay it.
  const ok = await payingFetch(`${mocked.url}/check?url=${encodeURIComponent(P + '/a')}`);
  assert.equal(ok.status, 200);
  const settledHeader = lastPaymentHeader;
  const replay = await fetch(`${mocked.url}/check?url=${encodeURIComponent(P + '/a')}`, { headers: { 'payment-signature': settledHeader } });
  assert.notEqual(replay.status, 200, 'replay must not be served');
  console.log('       replay status:', replay.status);
});
await t('garbage payment header -> not served', async () => {
  const r = await fetch(`${mocked.url}/check?url=${encodeURIComponent(P + '/a')}`, { headers: { 'payment-signature': 'e30=' } });
  assert.notEqual(r.status, 200);
});
await t('payment to the wrong recipient is rejected by the verifier', async () => {
  // Build a payment against requirements that point somewhere else, then present it to the real server.
  const other = await listen(createApp({ ...baseCfg, payTo: '0x000000000000000000000000000000000000dEaD', facilitatorUrl: mock.url }, { checker: testChecker }));
  let h = null;
  const f = async (i, init) => { const hh = new Headers(init?.headers || (i instanceof Request ? i.headers : {})); if (hh.get('payment-signature')) h = hh.get('payment-signature'); return fetch(i, init); };
  await wrapFetchWithPaymentFromConfig(f, { schemes: [{ network: 'eip155:84532', client: new ExactEvmScheme(payer) }] })(`${other.url}/check?url=${encodeURIComponent(P + '/a')}`);
  other.s.close();
  assert.ok(h);
  const r = await fetch(`${mocked.url}/check?url=${encodeURIComponent(P + '/a')}`, { headers: { 'payment-signature': h } });
  assert.notEqual(r.status, 200);
});

// ---------------- Part 3: real facilitator, signed payment, unfunded payer ----------------
console.log('\nPart 3: REAL facilitator with a signed payment from the unfunded throwaway key');
const realPay = wrapFetchWithPaymentFromConfig(fetch, { schemes: [{ network: 'eip155:84532', client: new ExactEvmScheme(payer) }] });
await t('real facilitator rejects an unfunded payer (or settles, if the key has been funded)', async () => {
  const r = await realPay(`${real.url}/check?url=${encodeURIComponent(P + '/a')}`);
  const hdr = r.headers.get('payment-required');
  const reason = hdr ? decode(hdr).error : (await r.text()).slice(0, 200);
  console.log(`       status=${r.status} payer=${payer.address} facilitator said: ${reason}`);
  if (r.status === 200) {
    const s = decodePaymentResponseHeader(r.headers.get('payment-response'));
    console.log('       FUNDED PATH: on-chain settlement tx', s.transaction);
    assert.equal(s.success, true);
  } else {
    assert.equal(r.status, 402);
    assert.match(String(reason), /insufficient|funds|balance|invalid|verif/i);
  }
});

real.s.close(); mocked.s.close(); await mock.close(); pages.close(); await testChecker.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
