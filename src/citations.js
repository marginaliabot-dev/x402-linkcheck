// Zero-dependency citation-claim extractor and verifier for Markdown docs.
// Pairs quoted claims with their adjacent external links (without needing #:~:text= fragments)
// and verifies whether the target page still contains the quoted text.
import net from 'node:net';

const URL_RE = /https?:\/\/(?:\\[()\[\]_*~]|[^\s<>"'`\\])+/g;
const QUOTE_RE = /["\u201C]([^"\u201D]{12,400})["\u201D]/g;
const SKIP_HOSTS = /^(localhost|.*\.localhost|example\.(com|org|net)|.*\.example\.(com|org|net)|.*\.example|.*\.test|.*\.invalid|.*\.local|0\.0\.0\.0)$/i;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ldquo: '"', rdquo: '"', lsquo: "'", rsquo: "'", mdash: '-', ndash: '-', hellip: '...' };

const blocked = new net.BlockList();
for (const [addr, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(addr, prefix, 'ipv4');
for (const [addr, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32]])
  blocked.addSubnet(addr, prefix, 'ipv6');

function isPrivateIp(addr) {
  let a = addr;
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a);
  if (m) a = m[1];
  const fam = net.isIPv4(a) ? 'ipv4' : net.isIPv6(a) ? 'ipv6' : null;
  return !fam || blocked.check(a, fam);
}

export function cleanUrl(raw) {
  let u = raw.replace(/\\([()\[\]_*~])/g, '$1'), depth = { ')': 0, ']': 0 };
  const open = { '(': ')', '[': ']' };
  for (let i = 0; i < u.length; i++) {
    const ch = u[i];
    if (open[ch]) depth[open[ch]]++;
    else if (ch in depth) { if (depth[ch] === 0) { u = u.slice(0, i); break; } depth[ch]--; }
  }
  for (;;) {
    const before = u;
    u = u.replace(/[.,;:!?*_~]+$/, '');
    for (const [o, c] of [['(', ')'], ['[', ']'], ['{', '}']]) {
      if (u.endsWith(c) && u.split(o).length < u.split(c).length) u = u.slice(0, -1);
    }
    if (u === before) return u;
  }
}

function shouldSkip(url) {
  let u;
  try { u = new URL(url); } catch { return true; }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (SKIP_HOSTS.test(host)) return true;
  if (!host.includes('.') && !net.isIP(host)) return true;
  if (net.isIP(host) && isPrivateIp(host)) return true;
  if (/[{}$<>|^]|%7B|\.\.\.|XXX/i.test(url)) return true;
  if (/^img\.shields\.io$/i.test(host)) return true;
  if (/\.(svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|mp4|webm|pdf)$/i.test(u.pathname)) return true;
  return false;
}

function safeChar(n) { try { return String.fromCodePoint(n); } catch { return ' '; } }

export function htmlToText(html) {
  return String(html || '')
    .replace(/<(script|style|noscript|template)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => safeChar(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => safeChar(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => (ENTITIES[n.toLowerCase()] ?? m));
}

export function normalizeText(s) {
  return String(s || '')
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201F\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function findQuote(text, quote) {
  if (text.includes(quote)) return 'exact';
  const nt = normalizeText(text);
  const nq = normalizeText(quote);
  if (nq && nt.includes(nq)) return 'normalized';
  return null;
}

function scrubNonProse(line) {
  return line
    .replace(/(`+)[^`]*?\1/g, (m) => ' '.repeat(m.length))
    .replace(/<!--.*?-->/g, (m) => ' '.repeat(m.length))
    .replace(/!\[[^\]]*\]\([^)]*\)/g, (m) => ' '.repeat(m.length))
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^>]*)?\/?>/g, (m) => ' '.repeat(m.length));
}

function firstValidUrl(str) {
  for (const m of str.matchAll(URL_RE)) {
    const url = cleanUrl(m[0]);
    if (url.length >= 12 && !shouldSkip(url)) return url;
  }
  return null;
}

/**
 * Extract [{ url, quote, file, line, pattern }] from Markdown text.
 * Skips fenced code blocks and inline code.
 */
export function extractCitations(text, file = '') {
  const out = [];
  const seen = new Set();
  const add = (url, quote, line, pattern) => {
    const q = quote.replace(/\s+/g, ' ').trim();
    if (q.length < 12 || q.length > 400) return;
    if (/^https?:\/\//i.test(q)) return;
    const key = `${line}|${url}|${q.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ url, quote: q, file, line, pattern });
  };

  let fence = null;
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const f = /^\s*(`{3,}|~{3,})/.exec(raw);
    if (f) {
      if (!fence) { fence = f[1][0]; continue; }
      if (f[1][0] === fence) { fence = null; continue; }
    }
    if (fence) continue;

    const line = scrubNonProse(raw);

    // 1. Blockquote attribution: "> quoted text" followed by "> — [src](url)" or "[src](url)"
    if (/^\s*>\s*/.test(line)) {
      const bqText = line.replace(/^\s*>\s*/, '').trim();
      const sameLineUrl = firstValidUrl(bqText);
      const nextLine = i + 1 < lines.length ? scrubNonProse(lines[i + 1]) : '';
      const nextLineUrl = /^\s*(?:>\s*)?(?:—|--|-|source:|via)\s*/i.test(nextLine)
        ? firstValidUrl(nextLine)
        : null;

      const targetUrl = sameLineUrl || nextLineUrl;
      if (targetUrl) {
        const stripped = bqText
          .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
          .replace(URL_RE, '')
          .replace(/^\s*["\u201C]+|["\u201D]+\s*$/g, '')
          .replace(/[\s(—–-]+$/, '')
          .trim();
        if (stripped.length >= 12 && stripped.length <= 400 && !/^\s*(?:—|--|-|source:|via)/i.test(bqText)) {
          add(targetUrl, stripped, i + 1, sameLineUrl ? 'blockquote-inline' : 'blockquote-nextline');
          continue;
        }
      }
    }

    // 2. Same-line quotes paired with nearest external URL on the same line
    const urls = [];
    for (const m of line.matchAll(URL_RE)) {
      const url = cleanUrl(m[0]);
      if (url.length >= 12 && !shouldSkip(url)) {
        urls.push({ url, start: m.index, end: m.index + m[0].length });
      }
    }
    if (urls.length === 0) continue;

    for (const qm of line.matchAll(QUOTE_RE)) {
      const qStart = qm.index;
      const qEnd = qm.index + qm[0].length;
      let best = null;
      let bestDist = Infinity;
      for (const u of urls) {
        const dist = u.start >= qEnd ? u.start - qEnd : qStart >= u.end ? qStart - u.end : 0;
        if (dist <= 120 && dist < bestDist) {
          bestDist = dist;
          best = u;
        }
      }
      if (best) {
        add(best.url, qm[1], i + 1, best.start >= qEnd ? 'quote-before-link' : 'link-before-quote');
      }
    }
  }

  return out;
}

/**
 * Check whether a fetched page body still contains the cited quote.
 */
export function verifyCitationText(body, quote, contentType = 'text/html') {
  const plain = /html|xml/i.test(contentType) ? htmlToText(body) : String(body || '');
  const matchType = findQuote(plain, quote);
  return { matched: Boolean(matchType), matchType };
}
