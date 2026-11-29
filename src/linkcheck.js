// Link and citation checker. Safe-by-default: refuses private/loopback targets (SSRF),
// caps redirects, time and body size.
import dns from 'node:dns';
import net from 'node:net';
import { Agent, request } from 'undici';

export const LIMITS = {
  maxItems: 10,
  maxUrlLength: 2048,
  maxQuoteLength: 500,
  maxRedirects: 5,
  itemTimeoutMs: Number(process.env.FETCH_TIMEOUT_MS || 5_000),     // per URL fetch (all redirect hops + body)
  waybackTimeoutMs: Number(process.env.WAYBACK_TIMEOUT_MS || 4_000), // per Wayback lookup
  requestDeadlineMs: Number(process.env.REQUEST_DEADLINE_MS || 20_000), // whole paid request
  maxBodyBytes: 2 * 1024 * 1024,
  concurrency: 5,
};

export const USER_AGENT =
  'MarginaliaLinkCheck/0.2 (automated AI agent run by Marginalia, automated by @Bhodl2; paid link checks over x402; contact https://x.com/marginalia_ai)';

// ---- address blocking -------------------------------------------------------
const blocked = new net.BlockList();
for (const [addr, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(addr, prefix, 'ipv4');
for (const [addr, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32]])
  blocked.addSubnet(addr, prefix, 'ipv6');

// Opt-in escape hatch for hosts whose DNS is rewritten by an egress proxy (e.g. the box,
// where every hostname resolves to 198.18.0.1). Never set this on a normal host.
function makeAllowList(cidrs = []) {
  const bl = new net.BlockList();
  for (const c of cidrs) { const [a, p] = c.split('/'); bl.addSubnet(a, Number(p), net.isIPv6(a) ? 'ipv6' : 'ipv4'); }
  return bl;
}

export function isBlockedAddress(address, allowList = null) {
  let a = address;
  // IPv4-mapped IPv6, e.g. ::ffff:127.0.0.1
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a);
  if (m) a = m[1];
  const family = net.isIPv4(a) ? 'ipv4' : net.isIPv6(a) ? 'ipv6' : null;
  if (!family) return true;
  if (allowList && allowList.check(a, family)) return false;
  return blocked.check(a, family);
}

function makeLookup(allowPrivate, allowList) {
  return (hostname, options, cb) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addrs) => {
      if (err) return cb(err);
      const list = Array.isArray(addrs) ? addrs : [{ address: addrs, family: net.isIPv6(addrs) ? 6 : 4 }];
      if (!allowPrivate) {
        for (const a of list) {
          if (isBlockedAddress(a.address, allowList)) {
            const e = new Error(`blocked address ${a.address} for ${hostname}`);
            e.code = 'EBLOCKED';
            return cb(e);
          }
        }
      }
      if (options && options.all) return cb(null, list);
      return cb(null, list[0].address, list[0].family);
    });
  };
}

// ---- text helpers -----------------------------------------------------------
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ldquo: '"', rdquo: '"', lsquo: "'", rsquo: "'", mdash: '-', ndash: '-', hellip: '...' };

export function htmlToText(html) {
  return html
    .replace(/<(script|style|noscript|template)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => safeChar(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => safeChar(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => (ENTITIES[n.toLowerCase()] ?? m));
}
function safeChar(n) { try { return String.fromCodePoint(n); } catch { return ' '; } }

export function normalizeText(s) {
  return s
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

// ---- input validation -------------------------------------------------------
export function parseItems(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.items))
    return { error: 'body must be {"items":[{"url":"https://...","quote":"optional text"}, ...]}' };
  if (body.items.length === 0) return { error: 'items is empty' };
  if (body.items.length > LIMITS.maxItems) return { error: `at most ${LIMITS.maxItems} items per request` };
  const items = [];
  for (const [i, raw] of body.items.entries()) {
    const it = typeof raw === 'string' ? { url: raw } : raw;
    if (!it || typeof it.url !== 'string') return { error: `items[${i}].url must be a string` };
    if (it.url.length > LIMITS.maxUrlLength) return { error: `items[${i}].url too long` };
    if (it.quote !== undefined && (typeof it.quote !== 'string' || it.quote.length === 0 || it.quote.length > LIMITS.maxQuoteLength))
      return { error: `items[${i}].quote must be a 1-${LIMITS.maxQuoteLength} char string` };
    items.push({ url: it.url, quote: it.quote });
  }
  return { items };
}

// ---- checker ----------------------------------------------------------------
async function waybackLookup(url, signal) {
  const api = 'https://archive.org/wayback/available?url=' + encodeURIComponent(url);
  try {
    const res = await request(api, { method: 'GET', headers: { 'user-agent': USER_AGENT }, signal, headersTimeout: LIMITS.waybackTimeoutMs, bodyTimeout: LIMITS.waybackTimeoutMs });
    if (res.statusCode !== 200) { await res.body.dump(); return { available: null, error: `archive.org availability api returned ${res.statusCode}` }; }
    const j = await res.body.json();
    const c = j?.archived_snapshots?.closest;
    if (c && c.available) return { available: true, snapshot_url: c.url, timestamp: c.timestamp, status: c.status };
    return { available: false };
  } catch (e) {
    return { available: null, error: `wayback lookup failed: ${e.code || e.message}` };
  }
}

export function createChecker(opts = {}) {
  const allowPrivate = opts.allowPrivate === true;
  const allowList = makeAllowList(opts.allowCidrs ?? (process.env.LINKCHECK_ALLOW_CIDR ? process.env.LINKCHECK_ALLOW_CIDR.split(',') : []));
  const wayback = opts.wayback ?? waybackLookup;
  const dispatcher = new Agent({
    connect: { lookup: makeLookup(allowPrivate, allowList), timeout: LIMITS.itemTimeoutMs },
    headersTimeout: LIMITS.itemTimeoutMs,
    bodyTimeout: LIMITS.itemTimeoutMs,
  });

  async function fetchFollowing(startUrl, signal) {
    const hops = [];
    let current = startUrl;
    for (let i = 0; i <= LIMITS.maxRedirects; i++) {
      const u = new URL(current); // validated by caller for first hop; re-validate here for later hops
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw Object.assign(new Error(`unsupported scheme ${u.protocol}`), { code: 'EBADSCHEME' });
      if (!allowPrivate && net.isIP(u.hostname.replace(/^\[|\]$/g, '')) && isBlockedAddress(u.hostname.replace(/^\[|\]$/g, ''), allowList))
        throw Object.assign(new Error('blocked address'), { code: 'EBLOCKED' });
      const res = await request(current, {
        method: 'GET', dispatcher, signal,
        headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5' },
      });
      const status = res.statusCode;
      const loc = res.headers.location;
      if (status >= 300 && status < 400 && loc) {
        await res.body.dump();
        const next = new URL(loc, current).toString();
        hops.push({ from: current, to: next, status });
        if (i === LIMITS.maxRedirects) return { hops, tooManyRedirects: true, status, finalUrl: next };
        current = next;
        continue;
      }
      return { hops, res, status, finalUrl: current };
    }
  }

  async function readBody(res) {
    const chunks = [];
    let size = 0, truncated = false;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > LIMITS.maxBodyBytes) {
        const keep = chunk.length - (size - LIMITS.maxBodyBytes);
        if (keep > 0) chunks.push(chunk.subarray(0, keep));
        truncated = true;
        res.body.destroy();
        break;
      }
      chunks.push(chunk);
    }
    return { buf: Buffer.concat(chunks), truncated };
  }

  async function checkOne({ url, quote }, parentSignal) {
    const out = { url, final_url: null, status: null, ok: false, redirects: [], wayback: null, quote: null, error: null };
    let parsed;
    try { parsed = new URL(url); } catch { out.error = 'invalid_url'; return out; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') { out.error = 'unsupported_scheme'; return out; }
    if (parsed.username || parsed.password) { out.error = 'credentials_in_url_not_allowed'; return out; }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), LIMITS.itemTimeoutMs);
    const signal = parentSignal ? AbortSignal.any([ac.signal, parentSignal]) : ac.signal;
    try {
      let fetched;
      try {
        fetched = await fetchFollowing(url, signal);
        out.redirects = fetched.hops;
        out.status = fetched.status;
        out.final_url = fetched.finalUrl;
        out.ok = fetched.status >= 200 && fetched.status < 300;
        if (fetched.tooManyRedirects) out.error = 'too_many_redirects';
        if (quote !== undefined) {
          if (!fetched.res) out.quote = { requested: quote, found: null, method: null, note: 'not_checked: no page body (redirect limit)' };
          else {
            const ct = String(fetched.res.headers['content-type'] || '').toLowerCase();
            if (!/^(text\/|application\/xhtml|application\/xml|application\/json)/.test(ct)) {
              await fetched.res.body.dump();
              out.quote = { requested: quote, found: null, method: null, note: `not_checked: unsupported content-type ${ct || 'unknown'}` };
            } else {
              const { buf, truncated } = await readBody(fetched.res);
              let text = buf.toString('utf8');
              if (ct.includes('html') || ct.includes('xml')) text = htmlToText(text);
              const method = findQuote(text, quote);
              out.quote = { requested: quote, found: method !== null, method, body_truncated: truncated || undefined };
              if (!method && truncated) out.quote.note = `only the first ${LIMITS.maxBodyBytes} bytes were searched`;
            }
          }
        } else if (fetched.res) {
          await fetched.res.body.dump();
        }
      } catch (e) {
        out.error = e.code === 'EBLOCKED' || /blocked address/.test(e.message) ? 'blocked_address'
          : parentSignal?.aborted ? 'deadline_exceeded'
          : e.name === 'AbortError' || e.code === 'UND_ERR_ABORTED' ? 'timeout'
          : e.code === 'EBADSCHEME' ? 'unsupported_scheme'
          : (e.cause?.code === 'EBLOCKED' ? 'blocked_address' : (e.code || e.cause?.code || 'fetch_failed'));
        if (quote !== undefined) out.quote = { requested: quote, found: null, method: null, note: 'not_checked: page not fetched' };
      }
      // Wayback runs after the fetch and is skipped for blocked targets, so private
      // hostnames/addresses are never sent to archive.org.
      clearTimeout(timer);
      if (out.error === 'blocked_address') out.wayback = { available: null, error: 'skipped' };
      else if (parentSignal?.aborted) out.wayback = { available: null, error: 'skipped: request deadline' };
      else {
        const wac = new AbortController();
        const wt = setTimeout(() => wac.abort(), LIMITS.waybackTimeoutMs);
        try { out.wayback = await wayback(url, parentSignal ? AbortSignal.any([wac.signal, parentSignal]) : wac.signal); }
        finally { clearTimeout(wt); }
      }
    } finally {
      clearTimeout(timer);
    }
    return out;
  }

  // Runs items with bounded concurrency under one overall deadline. Items that cannot
  // start or finish before the deadline come back with error 'deadline_exceeded'.
  async function checkAll(items, { deadlineMs = opts.requestDeadlineMs ?? LIMITS.requestDeadlineMs } = {}) {
    const results = new Array(items.length);
    const master = new AbortController();
    let deadlineTimer;
    const deadline = new Promise((resolve) => { deadlineTimer = setTimeout(() => { master.abort(); resolve('deadline'); }, deadlineMs); });
    const late = (it) => ({ url: it.url, final_url: null, status: null, ok: false, redirects: [], wayback: null,
      quote: it.quote !== undefined ? { requested: it.quote, found: null, method: null, note: 'not_checked: request deadline' } : null, error: 'deadline_exceeded' });
    let next = 0;
    const workers = Array.from({ length: Math.min(LIMITS.concurrency, items.length) }, async () => {
      while (true) {
        const i = next++;
        if (i >= items.length) return;
        if (master.signal.aborted) { results[i] = late(items[i]); continue; }
        const r = await Promise.race([checkOne(items[i], master.signal), deadline]);
        results[i] = r === 'deadline' ? late(items[i]) : r;
      }
    });
    await Promise.race([Promise.all(workers), deadline]);
    clearTimeout(deadlineTimer);
    for (let i = 0; i < items.length; i++) if (!results[i]) results[i] = late(items[i]);
    return results;
  }

  return { checkOne, checkAll, close: () => dispatcher.close() };
}
