import assert from 'node:assert/strict';
import { extractCitations, verifyCitationText } from '../src/citations.js';

let passed = 0;
const t = async (name, fn) => {
  try { await fn(); passed++; console.log('  ok  ', name); }
  catch (e) { console.error('  FAIL', name, '\n      ', e.message); process.exitCode = 1; }
};

console.log('citation extraction & verification');

await t('quote before link and link before quote on same line', () => {
  const md = [
    'As they note, "zero-copy parsing across streams" ([docs](https://a.dev/spec)).',
    'The [RFC](https://b.dev/rfc) states: "servers must return HTTP 402 on unpaid calls."',
  ].join('\n');
  const got = extractCitations(md, 'doc.md');
  assert.equal(got.length, 2);
  assert.deepEqual(got[0], {
    url: 'https://a.dev/spec',
    quote: 'zero-copy parsing across streams',
    file: 'doc.md',
    line: 1,
    pattern: 'quote-before-link',
  });
  assert.deepEqual(got[1], {
    url: 'https://b.dev/rfc',
    quote: 'servers must return HTTP 402 on unpaid calls.',
    file: 'doc.md',
    line: 2,
    pattern: 'link-before-quote',
  });
});

await t('blockquote with attribution on next line', () => {
  const md = [
    '> "All external references should be checked before merge."',
    '> — [Style Guide](https://c.dev/style)',
  ].join('\n');
  const got = extractCitations(md, 'guide.md');
  assert.equal(got.length, 1);
  assert.equal(got[0].url, 'https://c.dev/style');
  assert.equal(got[0].quote, 'All external references should be checked before merge.');
  assert.equal(got[0].pattern, 'blockquote-nextline');
});

await t('skips fenced code, inline code, short quotes, and placeholder hosts', () => {
  const md = [
    '```md',
    '"inside a code fence quote" ([x](https://a.dev/x))',
    '```',
    'inline `"quoted in code" (https://a.dev/y)`',
    '"too short" ([x](https://a.dev/z))',
    '"placeholder host should be skipped" ([x](https://example.com/p))',
  ].join('\n');
  assert.equal(extractCitations(md, 'skip.md').length, 0);
});

await t('verifyCitationText handles HTML entities and smart quotes', () => {
  const html = '<html><body><p>Servers must return &ldquo;HTTP 402&rdquo; on   unpaid calls.</p></body></html>';
  const res = verifyCitationText(html, 'servers must return "HTTP 402" on unpaid calls.', 'text/html');
  assert.deepEqual(res, { matched: true, matchType: 'normalized' });

  const miss = verifyCitationText(html, 'servers must return HTTP 500 on unpaid calls.', 'text/html');
  assert.deepEqual(miss, { matched: false, matchType: null });
});


await t('skips HTML tag attributes, badges, and markdown images', () => {
  const md = [
    '<a href="https://pypi.python.org/pypi/uv"><img src="https://img.shields.io/pypi/v/uv.svg" alt="Latest PyPI version"></a>',
    '<picture><source media="(prefers-color-scheme: dark)" srcset="https://github.com/astral-sh/uv/assets/1309177/03aa9163.svg"><img alt="Shows a bar chart with benchmark results." src="https://github.com/astral-sh/uv/assets/1309177/629e59c0.png"></picture>',
    '![Shows a bar chart with benchmark results.](https://example.dev/chart.png)',
    '<p>As they note, "zero-copy parsing across streams" ([docs](https://a.dev/spec)).</p>',
  ].join('\n');
  const got = extractCitations(md, 'README.md');
  assert.equal(got.length, 1);
  assert.equal(got[0].url, 'https://a.dev/spec');
  assert.equal(got[0].quote, 'zero-copy parsing across streams');
});

console.log(`\n${passed} passed`);
