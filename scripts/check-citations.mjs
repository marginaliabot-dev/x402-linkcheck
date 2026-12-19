#!/usr/bin/env node
// CLI / GitHub Action runner for markdown citation-claim verification.
// Usage:
//   node scripts/check-citations.mjs --paths docs,README.md [--comment-out comment.md] [--json] [--fail-on-drift]
import fs from 'node:fs';
import { walkMarkdownFiles, extractFromFiles, checkCitations, formatPrComment } from '../src/citation-runner.js';

function parseArgs(argv) {
  const out = { paths: [], json: false, failOnDrift: false, commentOut: null, concurrency: 4, timeoutMs: 8000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--paths' && argv[i + 1]) out.paths.push(...argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--comment-out' && argv[i + 1]) out.commentOut = argv[++i];
    else if (a === '--concurrency' && argv[i + 1]) out.concurrency = Number(argv[++i]) || 4;
    else if (a === '--timeout-ms' && argv[i + 1]) out.timeoutMs = Number(argv[++i]) || 8000;
    else if (a === '--json') out.json = true;
    else if (a === '--fail-on-drift') out.failOnDrift = true;
    else if (!a.startsWith('--')) out.paths.push(a);
  }
  if (out.paths.length === 0) out.paths.push('.');
  return out;
}

const args = parseArgs(process.argv.slice(2));
const files = walkMarkdownFiles(args.paths);
const citations = extractFromFiles(files);
const report = await checkCitations(citations, { concurrency: args.concurrency, timeoutMs: args.timeoutMs });
const markdown = formatPrComment(report);

if (args.commentOut) {
  fs.writeFileSync(args.commentOut, markdown, 'utf8');
}

if (args.json) {
  process.stdout.write(JSON.stringify({ filesScanned: files.length, ...report }, null, 2) + '\n');
} else {
  process.stdout.write(markdown);
}

if (args.failOnDrift && (report.summary.drift > 0 || report.summary.fetchErrors > 0)) {
  process.exit(1);
}
