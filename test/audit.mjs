// Tests for the docs audit: extraction rules and HEAD/GET/redirect classification
// against a local fixture server. No network.
import http from 'node:http';
import assert from 'node:assert/strict';
import { extractLinks, cleanUrl, shouldSkip, dedupe, createAuditor, hasAnchor, isSoftDead } from '../src/audit.js';

let passed = 0;
const t = async (name, fn) => { try { await fn(); passed++; console.log('  ok  ', name); } catch (e) { console.error('  FAIL', name, '\n      ', e.message); process.exitCode = 1; } };

console.log('audit extraction');
await t('markdown, autolink, html href, bare url; skips fences and inline code', () => {
  const md = [
    'See [docs](https://a.dev/x) and <https://b.dev/y>.',
    '<a href="https://c.dev/z">c</a> also https://d.dev/w, ok',
    '```js', 'fetch("https://in-fence.dev/no")', '```',
    'run `curl https://inline.dev/no` now',
    'wiki [w](https://en.wikipedia.org/wiki/Foo_(bar)).',
  ].join('\n');
  const got = extractLinks(md, 'f.md').map((o) => `${o.line} ${o.url}`);
  assert.deepEqual(got, ['1 https://a.dev/x', '1 https://b.dev/y', '2 https://c.dev/z', '2 https://d.dev/w', '7 https://en.wikipedia.org/wiki/Foo_(bar)']);
});
await t('markdown backslash-escapes stay inside the url', () => {
  const md = String.raw`tree-walk [alt](https://en.wikipedia.org/wiki/Interpreter_(computing\)#Variations)). and [u](https://a.dev/b\_c)`;
  const got = extractLinks(md, 'f.md').map((o) => o.url);
  assert.deepEqual(got, ['https://en.wikipedia.org/wiki/Interpreter_(computing)#Variations', 'https://a.dev/b_c']);
});
await t('cleanUrl strips prose punctuation, keeps balanced parens', () => {
  assert.equal(cleanUrl('https://x.dev/a).'), 'https://x.dev/a');
  assert.equal(cleanUrl('https://x.dev/a_(b)'), 'https://x.dev/a_(b)');
  assert.equal(cleanUrl('https://x.dev/spec/)-compatible'), 'https://x.dev/spec/');
});
await t('placeholder/local/template urls skipped', () => {
  assert.equal(shouldSkip('http://localhost:3000/x'), 'placeholder_host');
  assert.equal(shouldSkip('https://example.com'), 'placeholder_host');
  assert.equal(shouldSkip('http://192.168.1.1/'), 'private_ip');
  assert.equal(shouldSkip('https://api.dev/${id}'), 'template');
  assert.equal(shouldSkip('https://real.dev/ok'), null);
});
await t('dedupe merges fragments, keeps every file:line', () => {
  const g = dedupe([{ url: 'https://a.dev/p#one', file: 'a.md', line: 1 }, { url: 'https://a.dev/p#two', file: 'b.md', line: 9 }, { url: 'https://a.dev/p', file: 'c.md', line: 3 }, { url: 'https://a.dev/p#L10-L20', file: 'd.md', line: 1 }, { url: 'https://a.dev/p#/route?q=1', file: 'e.md', line: 1 }]);
  assert.equal(g.length, 1); assert.equal(g[0].occurrences.length, 5); assert.deepEqual([...g[0].fragments], ['one', 'two']);
});
await t('hasAnchor: id, github user-content, heading text', () => {
  assert.ok(hasAnchor('<h2 id="install">x</h2>', 'install'));
  assert.ok(hasAnchor('<a name="user-content-setup"></a>', 'setup'));
  assert.ok(hasAnchor('<h3>Getting Started</h3>', 'getting-started'));
  assert.ok(!hasAnchor('<h3 id="other">Other</h3>', 'install'));
});

const fixture = http.createServer((req, res) => {
  const r = {
    '/ok': () => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(req.method === 'HEAD' ? undefined : '<h2 id="here">h</h2>'); },
    '/nohead': () => { if (req.method === 'HEAD') { res.writeHead(405); return res.end(); } res.writeHead(200); res.end('x'); },
    '/moved': () => { res.writeHead(301, { location: '/ok' }); res.end(); },
    '/temp': () => { res.writeHead(302, { location: '/ok' }); res.end(); },
    '/moved-dead': () => { res.writeHead(308, { location: '/nope' }); res.end(); },
    '/challenge': () => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>Client Challenge</title>'); },
    '/gone': () => { res.writeHead(410); res.end(); },
    '/bot': () => { res.writeHead(403); res.end(); },
    '/rate': () => { res.writeHead(429); res.end(); },
    '/boom': () => { res.writeHead(500); res.end(); },
  }[req.url];
  (r || (() => { res.writeHead(404); res.end(); }))();
});
await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${fixture.address().port}`;
const a = createAuditor({ limits: { timeoutMs: 2000 } });

console.log('audit checking');
await t('categories: ok, HEAD-405 GET fallback, permanent vs temp redirect, dead, unverified, error', async () => {
  const c = async (p, o) => a.checkUrl(base + p, o);
  let r = await c('/ok'); assert.equal(r.category, 'ok'); assert.equal(r.method, 'HEAD');
  r = await c('/nohead'); assert.equal(r.category, 'ok'); assert.equal(r.method, 'GET');
  r = await c('/moved'); assert.equal(r.category, 'redirected'); assert.equal(r.permanent_redirect, true);
  r = await c('/temp'); assert.equal(r.category, 'redirected'); assert.equal(r.permanent_redirect, false);
  r = await c('/moved-dead'); assert.equal(r.category, 'dead'); assert.equal(r.status, 404);
  assert.equal((await c('/gone')).category, 'dead');
  assert.equal((await c('/bot')).category, 'unverified');
  assert.equal((await c('/rate')).category, 'unverified');
  assert.equal((await c('/boom')).category, 'error');
});
await t('fragments checked with GET body', async () => {
  const r = await a.checkUrl(base + '/ok', { fragments: ['here', 'missing'] });
  assert.equal(r.method, 'GET'); assert.deepEqual(r.missing_fragments, ['missing']);
});
await t('bot-challenge page: anchors not judged', async () => {
  const r = await a.checkUrl(base + '/challenge', { fragments: ['files'] });
  assert.equal(r.missing_fragments, null);
});
await t('checkAll keeps order', async () => {
  const rs = await a.checkAll(['/ok', '/gone', '/bot'].map((p) => ({ url: base + p, fragments: new Set() })));
  assert.deepEqual(rs.map((r) => r.category), ['ok', 'dead', 'unverified']);
});
await t('soft dead: article redirected to unrelated product page', () => {
  assert.equal(isSoftDead('https://www.targetprocess.com/articles/speed-in-software-development/', 'https://www.ibm.com/products/apptio-suite'), true);
  assert.equal(isSoftDead('https://owasp.org/www-project-top-ten', 'https://owasp.org/projects/top-ten'), false);
  assert.equal(isSoftDead('https://zapier.com/learn/remote-work/', 'https://zapier.com/blog/remote-work/'), false);
  assert.equal(isSoftDead('https://www.joelonsoftware.com/articles/Unicode.html', 'https://www.joelonsoftware.com/2003/10/08/x/'), false);
  assert.equal(isSoftDead('https://guide.freecodecamp.org/', 'https://www.freecodecamp.org/news/'), false);
});
await a.close();
fixture.close();
console.log(`${passed} passed`);
