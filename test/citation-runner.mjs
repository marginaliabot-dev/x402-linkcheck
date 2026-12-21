import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { walkMarkdownFiles, extractFromFiles, checkCitations, formatPrComment } from '../src/citation-runner.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'citation-runner-'));
try {
  fs.mkdirSync(path.join(tmp, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'node_modules', 'ignore.md'), '"should be ignored completely" https://docs.example.io/x\n');
  fs.writeFileSync(
    path.join(tmp, 'docs', 'guide.md'),
    [
      '# Guide',
      '',
      'Per the [RFC](https://spec.acme.dev/rfc), "all tokens expire after thirty minutes" by default.',
      '',
      '> Rate limits reset every sixty seconds at the top of the minute.',
      '> — [API docs](https://spec.acme.dev/limits)',
      '',
      'Also see "legacy endpoint remains supported forever" (https://spec.acme.dev/gone).',
    ].join('\n'),
  );

  // 1. Walk skips node_modules and finds docs/guide.md
  const files = walkMarkdownFiles([tmp]);
  assert.equal(files.length, 1);
  assert.ok(files[0].endsWith(path.join('docs', 'guide.md')));

  // 2. Extract + check with mock fetchFn (ok, drift, 404)
  const citations = extractFromFiles(files, tmp);
  assert.equal(citations.length, 3);

  const fetchCalls = [];
  const mockFetch = async (url) => {
    fetchCalls.push(url);
    if (url === 'https://spec.acme.dev/rfc') {
      return { ok: true, status: 200, contentType: 'text/html', body: '<p>All tokens expire after thirty minutes.</p>' };
    }
    if (url === 'https://spec.acme.dev/limits') {
      return { ok: true, status: 200, contentType: 'text/html', body: '<p>Rate limits reset every five minutes now.</p>' };
    }
    return { ok: false, status: 404, contentType: 'text/html', body: '' };
  };

  const report = await checkCitations(citations, { fetchFn: mockFetch, concurrency: 2 });
  assert.equal(fetchCalls.length, 3);
  assert.deepEqual(report.summary, { total: 3, uniqueUrls: 3, ok: 1, drift: 1, fetchErrors: 1 });

  // 3. PR comment formatting (with issues)
  const md = formatPrComment(report);
  assert.ok(md.includes('<!-- marginalia-citation-check -->'));
  assert.ok(md.includes('2 issues found'));
  assert.ok(md.includes('docs/guide.md:5'));
  assert.ok(md.includes('| drift |'));
  assert.ok(md.includes('error (HTTP 404)'));

  // 4. PR comment formatting (all passing)
  const passReport = {
    summary: { total: 1, uniqueUrls: 1, ok: 1, drift: 0, fetchErrors: 0 },
    results: [report.results[0]],
  };
  const passMd = formatPrComment(passReport);
  assert.ok(passMd.includes('all 1 cited claim verified'));

  // 5. CLI smoke test on empty markdown file (no network)
  const emptyMd = path.join(tmp, 'empty.md');
  fs.writeFileSync(emptyMd, '# Nothing cited here\n');
  const cli = spawnSync(process.execPath, ['scripts/check-citations.mjs', '--paths', emptyMd, '--json'], {
    cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
    encoding: 'utf8',
  });
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.filesScanned, 1);
  assert.equal(parsed.summary.total, 0);

  console.log('5/5 citation-runner tests passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
