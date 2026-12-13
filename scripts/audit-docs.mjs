#!/usr/bin/env node
// Docs link-rot audit.
//   node scripts/audit-docs.mjs --dir ./some/docs [--name myrepo]
//   node scripts/audit-docs.mjs --repo owner/repo [--path docs] [--ref HEAD]
// GitHub repos are fetched as a tarball from codeload.github.com (no git clone, no auth)
// into /workspace/marginalia/audits/<owner__repo>/src. Report: report.md + report.json.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { request } from 'undici';
import { AUDIT_LIMITS, AUDIT_USER_AGENT, createAuditor, dedupe, extractLinks, shouldSkip, walkDocs } from '../src/audit.js';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? [...a, [v.slice(2), arr[i + 1]?.startsWith('--') || arr[i + 1] === undefined ? true : arr[i + 1]]] : a), []));
const AUDITS = args.out || '/workspace/marginalia/audits';
const max = Number(args.max || AUDIT_LIMITS.maxUnique);

async function downloadRepo(repo, ref, dest) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('repo must be owner/repo');
  const url = `https://codeload.github.com/${repo}/tar.gz/${ref}`;
  const res = await request(url, { headers: { 'user-agent': AUDIT_USER_AGENT }, maxRedirections: 0 });
  if (res.statusCode !== 200) throw new Error(`${url} -> ${res.statusCode}`);
  const tgz = path.join(path.dirname(dest), 'src.tar.gz');
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(tgz, Buffer.from(await res.body.arrayBuffer()));
  const t = spawnSync('tar', ['-xzf', tgz, '-C', dest, '--strip-components=1'], { stdio: 'inherit' });
  if (t.status !== 0) throw new Error('tar failed');
  fs.rmSync(tgz);
  return url;
}

let root, name, source;
if (args.repo) {
  name = args.name || args.repo.replace('/', '__');
  const dest = path.join(AUDITS, name, 'src');
  if (!fs.existsSync(dest) || !args.cached) { fs.rmSync(dest, { recursive: true, force: true }); source = await downloadRepo(args.repo, args.ref || 'HEAD', dest); }
  else source = `https://codeload.github.com/${args.repo}/tar.gz/${args.ref || 'HEAD'} (cached)`;
  root = args.path ? path.join(dest, args.path) : dest;
} else if (args.dir) {
  root = path.resolve(args.dir); name = args.name || path.basename(root); source = root;
} else { console.error('usage: --dir <folder> | --repo owner/repo [--path sub] [--max 400]'); process.exit(2); }

const outDir = path.join(AUDITS, name);
fs.mkdirSync(outDir, { recursive: true });
const files = walkDocs(root);
const occ = [], skipped = {};
for (const f of files) {
  for (const o of extractLinks(fs.readFileSync(f, 'utf8'), path.relative(root, f))) {
    const why = shouldSkip(o.url);
    if (why) { skipped[why] = (skipped[why] || 0) + 1; continue; }
    occ.push(o);
  }
}
const allGroups = dedupe(occ);
if (args.dry) { console.log(JSON.stringify({ files: files.length, links: occ.length, unique: allGroups.length, skipped })); process.exit(0); }
const groups = allGroups.slice(0, max);
console.error(`${files.length} files, ${occ.length} links, ${allGroups.length} unique; checking ${groups.length}`);

const auditor = createAuditor();
const started = Date.now();
const results = await auditor.checkAll(groups, (d, n) => { if (d % 25 === 0 || d === n) console.error(`  ${d}/${n}`); });
await auditor.close();

const rows = groups.map((g, i) => ({ ...results[i], occurrences: g.occurrences }));
const count = (c) => rows.filter((r) => r.category === c).length;
const summary = {
  source, docs_root: path.relative(path.join(AUDITS, name), root) || '.', generated_at: new Date().toISOString(),
  files: files.length, total_links: occ.length, unique_urls: allGroups.length, checked: groups.length,
  capped: allGroups.length > groups.length,
  ok: count('ok'), redirected: count('redirected'),
  redirected_permanent: rows.filter((r) => r.category === 'redirected' && r.permanent_redirect).length,
  soft_dead_redirects: rows.filter((r) => r.soft_dead).length,
  dead_404_410: count('dead'), unverified_403_429: count('unverified'),
  other_errors: count('error'),
  timeouts: rows.filter((r) => r.error === 'timeout').length,
  missing_anchor_urls: rows.filter((r) => r.missing_fragments?.length).length,
  skipped_links: skipped, seconds: Math.round((Date.now() - started) / 1000),
};
fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify({ summary, results: rows }, null, 2));

const where = (r) => r.occurrences.map((o) => `${o.file}:${o.line}`).join(', ');
const sec = (title, list, fmt) => list.length ? `\n## ${title} (${list.length})\n\n${list.map(fmt).join('\n')}\n` : '';
const md = `# Link-rot audit: ${name}

Source: ${source}
Docs root: \`${summary.docs_root}\` (${summary.files} .md/.mdx files). Generated ${summary.generated_at} by marginalia-linkcheck.

| | count |
|---|---|
| external links (occurrences) | ${summary.total_links} |
| unique URLs | ${summary.unique_urls}${summary.capped ? ` (checked first ${summary.checked})` : ''} |
| OK (2xx, no redirect) | ${summary.ok} |
| redirected, ends 2xx | ${summary.redirected} (permanent 301/308: ${summary.redirected_permanent}) |
| dead (404/410) | ${summary.dead_404_410} |
| soft dead (redirect lands on an unrelated page, e.g. a product page or homepage; verify by hand) | ${summary.soft_dead_redirects} |
| unverified (401/403/429, likely bot-blocking) | ${summary.unverified_403_429} |
| other errors / timeouts | ${summary.other_errors} (timeouts: ${summary.timeouts}) |
| URLs with a #fragment not found in the served HTML (may be JS-rendered; verify by hand) | ${summary.missing_anchor_urls} |

Skipped (code blocks excluded; placeholders/local): ${JSON.stringify(skipped)}
User-Agent: \`${AUDIT_USER_AGENT}\`. HEAD first, GET fallback, 15s timeout, max ${AUDIT_LIMITS.concurrency} concurrent (${AUDIT_LIMITS.perHost} per host).
${sec('Dead (404/410)', rows.filter((r) => r.category === 'dead'), (r) => `- ${r.url} -> **${r.status}**${r.redirects.length ? ` (via ${r.final_url})` : ''} — ${where(r)}`)}
${sec('Soft dead (redirect lands on an unrelated page; verify by hand)', rows.filter((r) => r.soft_dead), (r) => `- ${r.url} -> ${r.final_url} — ${where(r)}`)}
${sec('Other errors / timeouts', rows.filter((r) => r.category === 'error'), (r) => `- ${r.url} -> ${r.status ?? r.error} — ${where(r)}`)}
${sec('Permanent redirects (update the link)', rows.filter((r) => r.category === 'redirected' && r.permanent_redirect), (r) => `- ${r.url} -> ${r.final_url} (${r.redirects[0].status}) — ${where(r)}`)}
${sec('Possibly missing #anchors (unverified; JS-rendered pages give false positives)', rows.filter((r) => r.missing_fragments?.length), (r) => `- ${r.url} #${r.missing_fragments.join(', #')} — ${where(r)}`)}
${sec('Unverified (blocked our checker)', rows.filter((r) => r.category === 'unverified'), (r) => `- ${r.url} -> ${r.status} — ${where(r)}`)}
`;
fs.writeFileSync(path.join(outDir, 'report.md'), md);
console.log(JSON.stringify(summary, null, 2));
console.log(`wrote ${path.join(outDir, 'report.md')} and report.json`);
