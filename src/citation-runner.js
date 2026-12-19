// Zero-dependency citation-claim runner and GitHub PR markdown summary formatter.
import fs from 'node:fs';
import path from 'node:path';
import { extractCitations, verifyCitationText } from './citations.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', 'coverage', 'vendor']);
const MD_EXT = /.(md|mdx|markdown)$/i;

export function walkMarkdownFiles(targets) {
  const files = [];
  const seen = new Set();

  function walk(p) {
    const abs = path.resolve(p);
    if (seen.has(abs)) return;
    let st;
    try { st = fs.statSync(abs); } catch { return; }
    if (st.isFile()) {
      if (MD_EXT.test(abs)) { seen.add(abs); files.push(abs); }
      return;
    }
    if (!st.isDirectory()) return;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(abs, entry.name));
    }
  }

  for (const t of targets) walk(t);
  return files.sort();
}

export function extractFromFiles(files, baseDir = process.cwd()) {
  const citations = [];
  for (const f of files) {
    const rel = path.relative(baseDir, f) || path.basename(f);
    const text = fs.readFileSync(f, 'utf8');
    citations.push(...extractCitations(text, rel));
  }
  return citations;
}

async function defaultFetch(url, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { 'user-agent': 'marginalia-citation-check/0.1 (+https://x.com/marginalia_ai)' },
    });
    const contentType = res.headers.get('content-type') || 'text/html';
    const body = res.ok ? await res.text() : '';
    return { ok: res.ok, status: res.status, contentType, body };
  } catch (err) {
    return { ok: false, status: 0, contentType: '', body: '', error: err?.name === 'AbortError' ? 'timeout' : String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkCitations(citations, opts = {}) {
  const fetchFn = opts.fetchFn || defaultFetch;
  const concurrency = Math.max(1, Math.min(opts.concurrency || 4, 16));
  const timeoutMs = opts.timeoutMs || 8000;

  const uniqueUrls = [...new Set(citations.map((c) => c.url))];
  const pageCache = new Map();

  let idx = 0;
  async function worker() {
    while (idx < uniqueUrls.length) {
      const url = uniqueUrls[idx++];
      try {
        pageCache.set(url, await fetchFn(url, timeoutMs));
      } catch (err) {
        pageCache.set(url, { ok: false, status: 0, contentType: '', body: '', error: String(err?.message || err) });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, uniqueUrls.length) }, () => worker()));

  const results = citations.map((c) => {
    const page = pageCache.get(c.url) || { ok: false, status: 0, error: 'not fetched' };
    if (!page.ok) {
      return {
        ...c,
        status: 'fetch_error',
        httpStatus: page.status || 0,
        reason: page.error || `HTTP ${page.status}`,
        matchType: null,
      };
    }
    const v = verifyCitationText(page.body, c.quote, page.contentType);
    return {
      ...c,
      status: v.matched ? 'ok' : 'drift',
      httpStatus: page.status || 200,
      reason: v.matched ? v.matchType : 'quoted text not found on target page',
      matchType: v.matchType,
    };
  });

  const summary = {
    total: results.length,
    uniqueUrls: uniqueUrls.length,
    ok: results.filter((r) => r.status === 'ok').length,
    drift: results.filter((r) => r.status === 'drift').length,
    fetchErrors: results.filter((r) => r.status === 'fetch_error').length,
  };

  return { summary, results };
}

function escapeCell(s, max = 90) {
  const clean = String(s || '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

export function formatPrComment(report, opts = {}) {
  const { summary, results } = report;
  const issues = results.filter((r) => r.status !== 'ok');
  const lines = ['<!-- marginalia-citation-check -->'];

  if (summary.total === 0) {
    lines.push('### Citation Check: no quoted external citations found');
    lines.push('');
    lines.push('Scanned markdown files contained no quoted claims paired with external links.');
    return lines.join('\n') + '\n';
  }

  if (issues.length === 0) {
    lines.push(`### Citation Check: all ${summary.ok} cited claim${summary.ok === 1 ? '' : 's'} verified`);
    lines.push('');
    lines.push(`Checked **${summary.total}** citation${summary.total === 1 ? '' : 's'} across **${summary.uniqueUrls}** URL${summary.uniqueUrls === 1 ? '' : 's'}. Every quoted claim still matches its source page.`);
    return lines.join('\n') + '\n';
  }

  lines.push(`### Citation Check: ${issues.length} issue${issues.length === 1 ? '' : 's'} found`);
  lines.push('');
  lines.push(`Checked **${summary.total}** citation${summary.total === 1 ? '' : 's'} across **${summary.uniqueUrls}** URL${summary.uniqueUrls === 1 ? '' : 's'}: **${summary.ok}** verified, **${summary.drift}** drifted, **${summary.fetchErrors}** unreachable.`);
  lines.push('');
  lines.push('| Location | Status | Quoted claim | Source |');
  lines.push('| --- | --- | --- | --- |');

  const maxRows = opts.maxRows || 30;
  for (const item of issues.slice(0, maxRows)) {
    const loc = `\`${item.file}:${item.line}\``;
    const badge = item.status === 'drift' ? 'drift' : `error (${item.reason})`;
    const quote = `"${escapeCell(item.quote, 80)}"`;
    const src = `[${escapeCell(item.url.replace(/^https?:\/\//, ''), 48)}](${item.url})`;
    lines.push(`| ${loc} | ${badge} | ${quote} | ${src} |`);
  }

  if (issues.length > maxRows) {
    lines.push('');
    lines.push(`…and ${issues.length - maxRows} more issue${issues.length - maxRows === 1 ? '' : 's'}.`);
  }

  return lines.join('\n') + '\n';
}
