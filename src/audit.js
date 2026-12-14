// Docs link-rot audit: extract external links from .md/.mdx files, check each unique URL
// politely (HEAD, GET fallback, manual redirects), and classify the results.
// Used by scripts/audit-docs.mjs. Separate from the paid x402 endpoint.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { Agent, request } from 'undici';
import { isBlockedAddress } from './linkcheck.js';

export const AUDIT_LIMITS = {
  concurrency: 4,        // global in-flight requests
  perHost: 2,            // in-flight requests per hostname
  timeoutMs: 15_000,     // per request attempt (HEAD or GET), all hops
  maxRedirects: 8,
  maxUnique: 400,
  maxBodyBytes: 3 * 1024 * 1024, // only read when checking a #fragment
  retries429: 2,         // polite retries on 429 before calling a URL unverified
  backoff429Ms: 4_000,   // doubles each retry
  hostCaps: { 'github.com': 1, 'raw.githubusercontent.com': 1 }, // stricter per-host caps
};

export const AUDIT_USER_AGENT =
  'Mozilla/5.0 (compatible; marginalia-linkcheck/0.3; docs link-rot audit by Marginalia, an openly automated AI; +https://x.com/marginalia_ai)';

// ---- extraction --------------------------------------------------------------
// allows markdown backslash-escapes inside a URL, e.g. Interpreter_(computing\)
const URL_RE = /https?:\/\/(?:\\[()\[\]_*~]|[^\s<>"'`\\])+/g;
const SKIP_HOSTS = /^(localhost|.*\.localhost|example\.(com|org|net)|.*\.example\.(com|org|net)|.*\.example|.*\.test|.*\.invalid|.*\.local|0\.0\.0\.0)$/i;

// Trim trailing punctuation and unbalanced closing brackets that belong to the prose.
export function cleanUrl(raw) {
  // cut at the first closing bracket that has no opener inside the URL, e.g. "[x](https://a/b)-suffix"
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

export function shouldSkip(url) {
  let u;
  try { u = new URL(url); } catch { return 'invalid_url'; }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (SKIP_HOSTS.test(host)) return 'placeholder_host';
  if (!host.includes('.') && !net.isIP(host)) return 'no_tld';
  if (net.isIP(host) && isBlockedAddress(host)) return 'private_ip';
  if (/[{}$<>|^]|%7B|\.\.\.|XXX/i.test(url)) return 'template';
  return null;
}

// Returns [{url, file, line}] for external links outside code fences and inline code.
export function extractLinks(text, file) {
  const out = [];
  let fence = null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (f) {
      if (!fence) { fence = f[1][0]; continue; }
      if (f[1][0] === fence) { fence = null; continue; }
    }
    if (fence) continue;
    const scrubbed = line.replace(/(`+)[^`]*?\1/g, (m) => ' '.repeat(m.length)); // inline code
    for (const m of scrubbed.matchAll(URL_RE)) {
      const url = cleanUrl(m[0]);
      if (url.length < 12) continue;
      out.push({ url, file, line: i + 1 });
    }
  }
  return out;
}

export function walkDocs(root) {
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(md|mdx)$/i.test(e.name)) files.push(p);
    }
  };
  walk(root);
  return files.sort();
}

// Group occurrences by URL-without-fragment; keep fragments per occurrence.
export function dedupe(occurrences) {
  const map = new Map();
  for (const o of occurrences) {
    let u;
    try { u = new URL(o.url); } catch { continue; }
    const frag = u.hash ? decodeURIComponent(u.hash.slice(1)) : null;
    u.hash = '';
    const key = u.toString();
    if (!map.has(key)) map.set(key, { url: key, occurrences: [], fragments: new Set() });
    const g = map.get(key);
    g.occurrences.push({ file: o.file, line: o.line, fragment: frag });
    // skip text fragments, SPA routes (#/x, #?q=), and GitHub JS-only line anchors (#L10, #L10-L20)
    if (frag && !frag.startsWith(':~:') && !/^[\/!?]|[?=&]/.test(frag) && !/^L\d+(C\d+)?(-L\d+(C\d+)?)?$/.test(frag)) g.fragments.add(frag);
  }
  return [...map.values()];
}

// ---- classification ----------------------------------------------------------
// category: ok | redirected | dead | unverified | error
export function classify(r) {
  if (r.error) return 'error';
  const s = r.status;
  if ([401, 403, 429, 999].includes(s)) return 'unverified';
  if (s === 404 || s === 410) return 'dead';
  if (s >= 200 && s < 300) return r.redirects.length ? 'redirected' : 'ok';
  return 'error';
}
export const isPermanent = (r) => r.redirects.length > 0 && [301, 308].includes(r.redirects[0].status);
// "soft dead": a redirect that ends 2xx but on an unrelated page (article -> vendor product page,
// post -> homepage). Status codes call it fine; the reader lands on something else. Heuristic: the
// original URL's last path slug has 2+ word tokens and fewer than half of them survive in the final URL.
export function isSoftDead(url, finalUrl) {
  try {
    const a = new URL(url), b = new URL(finalUrl);
    const seg = a.pathname.split('/').filter(Boolean).pop() || '';
    const toks = seg.toLowerCase().replace(/\.(html?|php|aspx?)$/, '').split(/[-_.+]+/).filter((t) => t.length >= 3 && !/^\d+$/.test(t));
    if (toks.length < 2) return false;
    const fin = (b.hostname + b.pathname + b.search).toLowerCase();
    return toks.filter((t) => fin.includes(t)).length < toks.length / 2;
  } catch { return false; }
}

// ---- checking ----------------------------------------------------------------
export function createAuditor(opts = {}) {
  const L = { ...AUDIT_LIMITS, ...(opts.limits || {}) };
  const dispatcher = new Agent({ connect: { timeout: L.timeoutMs }, headersTimeout: L.timeoutMs, bodyTimeout: L.timeoutMs });
  const headers = { 'user-agent': opts.userAgent || AUDIT_USER_AGENT, accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'accept-language': 'en' };

  async function follow(url, method, signal, wantBody) {
    const hops = [];
    let cur = url;
    for (let i = 0; i <= L.maxRedirects; i++) {
      const res = await request(cur, { method, headers, dispatcher, signal });
      const loc = res.headers.location;
      if (res.statusCode >= 300 && res.statusCode < 400 && loc) {
        await res.body.dump();
        const next = new URL(loc, cur).toString();
        hops.push({ from: cur, to: next, status: res.statusCode });
        cur = next;
        continue;
      }
      let body = null;
      if (wantBody && res.statusCode < 300 && /html/i.test(String(res.headers['content-type'] || ''))) {
        const chunks = []; let size = 0;
        for await (const c of res.body) { chunks.push(c); size += c.length; if (size > L.maxBodyBytes) { res.body.destroy(); break; } }
        body = Buffer.concat(chunks).toString('utf8');
      } else await res.body.dump();
      return { status: res.statusCode, finalUrl: cur, redirects: hops, body };
    }
    return { status: null, finalUrl: cur, redirects: hops, error: 'too_many_redirects' };
  }

  async function attempt(url, method, wantBody) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), L.timeoutMs);
    try { return await follow(url, method, ac.signal, wantBody); }
    catch (e) {
      const code = e.name === 'AbortError' || e.code === 'UND_ERR_ABORTED' || ac.signal.aborted ? 'timeout'
        : (e.code || e.cause?.code || e.message || 'fetch_failed');
      return { status: null, finalUrl: url, redirects: [], error: String(code) };
    } finally { clearTimeout(t); }
  }

  // HEAD first (unless we need the body for #fragments), GET fallback on anything not 2xx.
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

  // One HEAD-then-GET pass. A 429 gets up to L.retries429 polite retries with backoff
  // (GitHub rate-limits bursts; reporting those as "unverified" hid real results).
  async function probe(url, wantBody) {
    let r = null, method = 'GET';
    for (let tries = 0; ; tries++) {
      r = null; method = 'GET';
      if (!wantBody) { r = await attempt(url, 'HEAD', false); method = 'HEAD'; }
      if (!r || r.error || !(r.status >= 200 && r.status < 300)) { r = await attempt(url, 'GET', wantBody); method = 'GET'; }
      if (r.status !== 429 || tries >= L.retries429) return { r, method, retries429: tries };
      await sleep(L.backoff429Ms * 2 ** tries);
    }
  }

  async function checkUrl(url, { fragments = [] } = {}) {
    const wantBody = fragments.length > 0;
    let { r, method, retries429 } = await probe(url, wantBody);
    let note = null;
    // Some networks (this box included) can't reach port 80 at all. A plain http:// link that
    // fails at the network level is retried as https:// instead of being reported as an error.
    if (r.error && url.startsWith('http://')) {
      const https = 'https://' + url.slice(7);
      const alt = await probe(https, wantBody);
      if (!alt.r.error) { ({ r, method } = alt); note = 'checked_via_https'; }
      else note = 'http_unreachable_from_checker';
    }
    const out = { url, method, status: r.status, final_url: r.finalUrl, redirects: r.redirects, error: r.error || null };
    if (retries429) out.retries_429 = retries429;
    if (note) out.note = note;
    out.category = note === 'http_unreachable_from_checker' ? 'unverified' : classify(out);
    out.permanent_redirect = isPermanent(out);
    out.soft_dead = out.category === 'redirected' && isSoftDead(url, out.final_url);
    // bot-challenge interstitials (PyPI "Client Challenge", Cloudflare "Just a moment") return 200
    // but not the real page, so anchors on them cannot be judged
    if (wantBody && r.body && /<title>\s*(Client Challenge|Just a moment|Attention Required)/i.test(r.body)) out.missing_fragments = null;
    else if (wantBody && r.body) out.missing_fragments = fragments.filter((f) => !hasAnchor(r.body, f));
    else if (wantBody) out.missing_fragments = null; // not checkable (non-html or failed)
    return out;
  }

  async function checkAll(groups, onProgress) {
    const results = new Array(groups.length);
    const active = new Map();
    let done = 0;
    const pending = groups.map((g, i) => i);
    const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ''; } };
    async function worker() {
      for (;;) {
        // pick the first pending item whose host is under the per-host cap
        const idx = pending.findIndex((i) => (active.get(hostOf(groups[i].url)) || 0) < (L.hostCaps?.[hostOf(groups[i].url)] ?? L.perHost));
        if (idx === -1) { if (!pending.length) return; await new Promise((r) => setTimeout(r, 50)); continue; }
        const i = pending.splice(idx, 1)[0];
        const h = hostOf(groups[i].url);
        active.set(h, (active.get(h) || 0) + 1);
        try { results[i] = await checkUrl(groups[i].url, { fragments: [...(groups[i].fragments || [])] }); }
        finally { active.set(h, active.get(h) - 1); done++; onProgress?.(done, groups.length); }
      }
    }
    await Promise.all(Array.from({ length: Math.min(L.concurrency, groups.length) }, worker));
    return results;
  }

  return { checkUrl, checkAll, close: () => dispatcher.close() };
}

// id="x", name="x", or GitHub-rendered user-content-x anchors.
export function hasAnchor(html, frag) {
  const esc = frag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\b(id|name)\\s*=\\s*["']?(user-content-)?${esc}["'\\s>]`, 'i');
  if (re.test(html)) return true;
  // GitHub/markdown renderers with JS-generated ids: fall back to a heading-text match
  const slug = (s) => s.toLowerCase().replace(/<[^>]+>/g, '').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-');
  for (const m of html.matchAll(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/gi)) if (slug(m[1]) === frag.toLowerCase()) return true;
  return false;
}
