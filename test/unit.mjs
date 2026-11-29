// Unit tests for the checker. No payments involved. Uses a local fixture HTTP server
// (allowPrivate only in this test) and a fake wayback lookup, plus one optional live call.
import http from 'node:http';
import assert from 'node:assert/strict';
import { createChecker, isBlockedAddress, findQuote, htmlToText, parseItems, LIMITS } from '../src/linkcheck.js';

let passed = 0;
const t = async (name, fn) => { try { await fn(); passed++; console.log('  ok  ', name); } catch (e) { console.error('  FAIL', name, '\n      ', e.message); process.exitCode = 1; } };

const fixture = http.createServer((req, res) => {
  const route = {
    '/page': () => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><script>var x="secret needle"</script><body><p>The Quick  Brown\nFox said &ldquo;hello &amp; goodbye&rdquo; &mdash; twice.</p></body></html>'); },
    '/redir1': () => { res.writeHead(301, { location: '/redir2' }); res.end(); },
    '/redir2': () => { res.writeHead(302, { location: '/page' }); res.end(); },
    '/loop': () => { res.writeHead(302, { location: '/loop' }); res.end(); },
    '/gone': () => { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('nope'); },
    '/pdf': () => { res.writeHead(200, { 'content-type': 'application/pdf' }); res.end('%PDF-1.4 the quick brown fox'); },
    '/big': () => { res.writeHead(200, { 'content-type': 'text/plain' }); res.write('a'.repeat(LIMITS.maxBodyBytes + 1000)); res.end('FINDME'); },
    '/slow': () => { /* never responds */ },
  }[req.url];
  (route || (() => { res.writeHead(404); res.end(); }))();
});
await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${fixture.address().port}`;

const fakeWayback = async (url) => url.endsWith('/page') ? { available: true, snapshot_url: 'http://web.archive.org/web/2026/x', timestamp: '20260101000000', status: '200' } : { available: false };
const local = createChecker({ allowPrivate: true, wayback: fakeWayback });
const strict = createChecker({ wayback: fakeWayback });

console.log('checker behaviour');
await t('200 page, quote found exactly, wayback hit', async () => {
  const r = await local.checkOne({ url: `${base}/page`, quote: 'hello & goodbye' });
  assert.equal(r.status, 200); assert.equal(r.ok, true); assert.deepEqual(r.redirects, []);
  assert.equal(r.wayback.available, true); assert.equal(r.quote.found, true);
});
await t('quote matches after normalising whitespace, case, curly quotes, dashes', async () => {
  const r = await local.checkOne({ url: `${base}/page`, quote: 'the quick brown fox said "HELLO & goodbye" - twice' });
  assert.equal(r.quote.found, true); assert.equal(r.quote.method, 'normalized');
});
await t('text inside <script> is not searchable', async () => {
  const r = await local.checkOne({ url: `${base}/page`, quote: 'secret needle' });
  assert.equal(r.quote.found, false);
});
await t('missing quote reports found=false', async () => {
  const r = await local.checkOne({ url: `${base}/page`, quote: 'not on this page' });
  assert.equal(r.quote.found, false);
});
await t('redirect chain recorded, final status/url reported', async () => {
  const r = await local.checkOne({ url: `${base}/redir1` });
  assert.equal(r.redirects.length, 2);
  assert.deepEqual(r.redirects.map((h) => h.status), [301, 302]);
  assert.equal(r.final_url, `${base}/page`); assert.equal(r.status, 200);
});
await t('redirect loop stops at the cap', async () => {
  const r = await local.checkOne({ url: `${base}/loop` });
  assert.equal(r.error, 'too_many_redirects'); assert.equal(r.redirects.length, LIMITS.maxRedirects + 1);
});
await t('404 reported, ok=false, wayback miss', async () => {
  const r = await local.checkOne({ url: `${base}/gone`, quote: 'nope' });
  assert.equal(r.status, 404); assert.equal(r.ok, false); assert.equal(r.wayback.available, false);
});
await t('non-text content type: quote not checked, says why', async () => {
  const r = await local.checkOne({ url: `${base}/pdf`, quote: 'quick brown fox' });
  assert.equal(r.quote.found, null); assert.match(r.quote.note, /unsupported content-type/);
});
await t('body cap: text past the cap is not found, and the result says so', async () => {
  const r = await local.checkOne({ url: `${base}/big`, quote: 'FINDME' });
  assert.equal(r.quote.found, false); assert.equal(r.quote.body_truncated, true);
});
await t('per-item timeout', async () => {
  const quick = createChecker({ allowPrivate: true, wayback: fakeWayback });
  const old = LIMITS.itemTimeoutMs; LIMITS.itemTimeoutMs = 600;
  const r = await quick.checkOne({ url: `${base}/slow` });
  LIMITS.itemTimeoutMs = old; assert.equal(r.error, 'timeout');
});
await t('invalid url and non-http schemes are rejected', async () => {
  assert.equal((await local.checkOne({ url: 'not a url' })).error, 'invalid_url');
  assert.equal((await local.checkOne({ url: 'file:///etc/passwd' })).error, 'unsupported_scheme');
  assert.equal((await local.checkOne({ url: 'ftp://example.com/x' })).error, 'unsupported_scheme');
  assert.equal((await local.checkOne({ url: 'https://user:pw@example.com/' })).error, 'credentials_in_url_not_allowed');
});
await t('checkAll keeps order and handles mixed results', async () => {
  const rs = await local.checkAll([{ url: `${base}/gone` }, { url: `${base}/page` }, { url: 'nope' }]);
  assert.deepEqual(rs.map((r) => r.status ?? r.error), [404, 200, 'invalid_url']);
});

console.log('SSRF protection (default checker, private targets NOT allowed)');
await t('address classifier', () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '192.168.0.9', '172.16.5.5', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1'])
    assert.equal(isBlockedAddress(a), true, a);
  for (const a of ['93.184.216.34', '8.8.8.8', '2606:4700:4700::1111']) assert.equal(isBlockedAddress(a), false, a);
});
await t('loopback fixture is refused, and wayback is not queried about it', async () => {
  let queried = false;
  const c = createChecker({ wayback: async () => { queried = true; return { available: false }; } });
  const r = await c.checkOne({ url: `${base}/page`, quote: 'hello' });
  assert.equal(r.error, 'blocked_address'); assert.equal(r.status, null); assert.equal(queried, false);
});
await t('egress-proxy allow-list is opt-in and only unblocks what it names', async () => {
  const dflt = createChecker({ wayback: fakeWayback });
  const opted = createChecker({ allowCidrs: ['198.18.0.0/15'], wayback: fakeWayback });
  assert.equal(isBlockedAddress('198.18.0.1'), true);
  assert.equal(isBlockedAddress('198.18.0.1', null), true);
  assert.equal((await opted.checkOne({ url: 'http://127.0.0.1/' })).error, 'blocked_address'); // still blocked
  await dflt.close(); await opted.close();
});
await t('cloud metadata, localhost name, decimal/hex IP forms are refused', async () => {
  for (const u of ['http://169.254.169.254/latest/meta-data/', 'http://localhost:22/', 'http://2130706433/', 'http://0x7f000001/', 'http://[::1]/', 'http://0/'])
    assert.equal((await strict.checkOne({ url: u })).error, 'blocked_address', u);
});

console.log('input validation');
await t('parseItems', () => {
  assert.ok(parseItems({ items: ['https://a.example', { url: 'https://b.example', quote: 'q' }] }).items.length === 2);
  assert.ok(parseItems({}).error); assert.ok(parseItems({ items: [] }).error);
  assert.ok(parseItems({ items: Array(LIMITS.maxItems + 1).fill('https://a.example') }).error);
  assert.ok(parseItems({ items: [{ url: 5 }] }).error);
  assert.ok(parseItems({ items: [{ url: 'https://a.example', quote: '' }] }).error);
  assert.ok(parseItems({ items: [{ url: 'https://a.example', quote: 'x'.repeat(LIMITS.maxQuoteLength + 1) }] }).error);
});
await t('helpers', () => {
  assert.equal(findQuote('Hello World', 'Hello'), 'exact');
  assert.equal(findQuote('Hello   World', 'hello world'), 'normalized');
  assert.equal(findQuote('abc', 'xyz'), null);
  assert.ok(!htmlToText('<style>a{}</style><b>x</b>').includes('a{}'));
});

async function boxProxied() { // true when DNS is rewritten to the benchmarking range (the box's egress proxy)
  const { lookup } = await import('node:dns/promises');
  try { return (await lookup('example.com')).address.startsWith('198.18.'); } catch { return false; }
}
// Optional live call: real network + real archive.org. Skipped if offline.
console.log('live (real network, real Wayback availability API)');
try {
  const live = createChecker({ allowCidrs: process.env.LINKCHECK_ALLOW_CIDR ? undefined : (await boxProxied()) ? ['198.18.0.0/15'] : [] });
  const r = await live.checkOne({ url: 'https://example.com/', quote: 'This domain is for use in documentation examples' });
  await t('example.com: 200, quote found, wayback answers', async () => {
    assert.equal(r.status, 200); assert.equal(r.quote.found, true);
    assert.ok(r.wayback.available === true || r.wayback.available === false || r.wayback.error, JSON.stringify(r.wayback));
    console.log('       live result:', JSON.stringify({ final_url: r.final_url, redirects: r.redirects.length, wayback: r.wayback, quote_found: r.quote.found }));
  });
} catch (e) { console.log('  skip  live test (offline?)', e.message); }

fixture.close(); await local.close(); await strict.close();
console.log(`${passed} unit checks passed${process.exitCode ? ' (with failures)' : ''}`);
