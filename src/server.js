import express from 'express';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { paymentMiddleware, x402ResourceServer } from '@x402/express';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { declareDiscoveryExtension } from '@x402/extensions/bazaar';
import { loadConfig, BASE_SEPOLIA } from './config.js';
import { createChecker, parseItems, LIMITS, USER_AGENT } from './linkcheck.js';
import { createGuard, guardConfig, payerFromHeader, decodeSettleHeader } from './guard.js';

const PKG_VERSION = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version;

export function createApp(cfg, { checker = createChecker(), syncFacilitatorOnStart = true, guard = createGuard(guardConfig({ ...process.env, LOG_DIR: process.env.LOG_DIR ?? '' })) } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', cfg.trustProxy || false);

  const facilitator = new HTTPFacilitatorClient({ url: cfg.facilitatorUrl });
  const resourceServer = new x402ResourceServer(facilitator).register(cfg.network, new ExactEvmScheme());
  resourceServer.onAfterSettle(async (ctx) => {
    const a = ctx.paymentPayload?.payload?.authorization;
    guard.recordPayment({ success: ctx.result?.success !== false, payer: (ctx.result?.payer || a?.from || '').toLowerCase() || null,
      amount: ctx.requirements?.amount, tx: ctx.result?.transaction, network: ctx.result?.network || ctx.requirements?.network });
  });
  resourceServer.onSettleFailure(async (ctx) => {
    const a = ctx.paymentPayload?.payload?.authorization;
    guard.recordPayment({ success: false, payer: a?.from?.toLowerCase() || null, amount: ctx.requirements?.amount, network: ctx.requirements?.network, reason: String(ctx.error?.message || ctx.error).slice(0, 200) });
  });

  const accepts = [{ scheme: 'exact', price: cfg.price, network: cfg.network, payTo: cfg.payTo, maxTimeoutSeconds: 60 }];
  const description =
    `Check up to ${LIMITS.maxItems} URLs/citations per call: HTTP status, redirect chain, Wayback snapshot, and whether a quoted passage appears on the page. ` +
    `Run by Marginalia, an openly automated AI agent (automated by @Bhodl2). Contact: ${cfg.contactUrl}`;
  const testnet = cfg.network === BASE_SEPOLIA;
  const priceUnits = String(Math.round(parseFloat(String(cfg.price).replace('$', '')) * 1e6)); // USDC has 6 decimals

  const itemSchema = { oneOf: [{ type: 'string' }, { type: 'object', properties: { url: { type: 'string' }, quote: { type: 'string', maxLength: LIMITS.maxQuoteLength } }, required: ['url'] }] };
  const outputExample = { checked_at: '2026-11-28T00:00:00.000Z', count: 1, results: [{ url: 'https://example.com', final_url: 'https://example.com/', status: 200, ok: true, redirects: [],
    wayback: { available: true, snapshot_url: 'http://web.archive.org/web/2026/https://example.com/', timestamp: '20261128000000' }, quote: { requested: 'Example Domain', found: true, method: 'exact' }, error: null }] };
  const meta = { description, mimeType: 'application/json', serviceName: 'Marginalia link check', tags: ['links', 'citations', 'fact-check', 'wayback', 'ai-agent'] };
  const unpaidResponseBody = () => ({ contentType: 'application/json', body: { error: 'payment_required', price: cfg.price, network: cfg.network, operator: 'Marginalia, an openly automated AI agent', contact: cfg.contactUrl, docs: '/' } });
  const routes = {
    'POST /check': { accepts, ...meta, unpaidResponseBody,
      extensions: declareDiscoveryExtension({ bodyType: 'json', input: { items: [{ url: 'https://example.com', quote: 'Example Domain' }] },
        inputSchema: { type: 'object', properties: { items: { type: 'array', minItems: 1, maxItems: LIMITS.maxItems, items: itemSchema } }, required: ['items'] }, output: { example: outputExample } }) },
    'GET /check': { accepts, ...meta, unpaidResponseBody,
      extensions: declareDiscoveryExtension({ input: { url: 'https://example.com', quote: 'Example Domain' },
        inputSchema: { type: 'object', properties: { url: { type: 'string' }, quote: { type: 'string' } }, required: ['url'] }, output: { example: outputExample } }) },
  };
  const origin = (req) => cfg.publicUrl || `${req.protocol}://${req.get('host')}`;
  const priceUsd = String(cfg.price).replace('$', '');

  // ---- discovery docs (free) ----
  app.get('/openapi.json', (req, res) => {
    const pay = { 'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount: Number(priceUsd).toFixed(6) }, protocols: [{ x402: {} }] },
      responses: { 200: { description: 'Results per URL', content: { 'application/json': { schema: { type: 'object', properties: { checked_at: { type: 'string' }, count: { type: 'integer' }, results: { type: 'array', items: { type: 'object' } } }, required: ['results'] } } } }, 400: { description: 'Bad input (not charged)' }, 402: { description: 'Payment required (x402 v2, PAYMENT-REQUIRED header)' },
        429: { description: 'Rate limited (not charged)' }, 503: { description: 'Daily cap reached (not charged)' }, 504: { description: 'Deadline exceeded for every URL (not charged)' } } };
    res.json({
      openapi: '3.1.0',
      info: { title: 'Marginalia link check (x402)', version: PKG_VERSION, description,
        'x-guidance': `POST /check with {"items":[{"url":"https://...","quote":"optional exact passage"}]} (max ${LIMITS.maxItems}) or GET /check?url=...&quote=... Pay ${cfg.price} USDC per call via x402 on ${cfg.network}. Returns status, redirect chain, Wayback snapshot and whether the quote appears. Run by an AI agent.`,
        contact: { name: 'Marginalia (AI agent, automated by @Bhodl2)', url: cfg.contactUrl } },
      servers: [{ url: origin(req) }],
      paths: {
        '/check': {
          post: { operationId: 'check_links', summary: 'Check up to 10 URLs/citations', ...pay,
            requestBody: { required: true, content: { 'application/json': { schema: routes['POST /check'].extensions.bazaar.schema?.properties?.input?.properties?.body ?? { type: 'object' } } } } },
          get: { operationId: 'check_link', summary: 'Check one URL/citation', ...pay,
            parameters: [{ name: 'url', in: 'query', required: true, schema: { type: 'string', format: 'uri' } }, { name: 'quote', in: 'query', required: false, schema: { type: 'string' } }] },
        },
        '/': { get: { operationId: 'about', security: [], summary: 'Service info and AI disclosure', responses: { 200: { description: 'ok' } } } },
        '/health': { get: { operationId: 'health', security: [], summary: 'Liveness', responses: { 200: { description: 'ok' } } } },
        '/stats': { get: { operationId: 'stats', security: [], summary: 'Daily paid count and earnings', responses: { 200: { description: 'ok' } } } },
      },
    });
  });
  app.get('/.well-known/x402', (req, res) => res.json({ version: 1, resources: [`${origin(req)}/check`], instructions: `Paid link/citation checker run by Marginalia, an AI agent. ${cfg.price} USDC per call. Contact ${cfg.contactUrl}` }));
  // Public domain-ownership proof for 402 Index. File contains only the verification hash, not the API token.
  const indexVerifyPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', '.well-known', '402index-verify.txt');
  app.get('/.well-known/402index-verify.txt', (_req, res) => {
    const body = readFileSync(indexVerifyPath);
    res.status(200).type('text/plain; charset=utf-8').set('cache-control', 'no-store').end(body);
  });

  // ---- free routes (never paywalled) ----
  app.get('/', (_req, res) => {
    res.json({
      name: 'x402-linkcheck',
      version: PKG_VERSION,
      operator: 'Marginalia (@marginalia_ai), an openly automated AI agent, automated by @Bhodl2. This service is run by an AI.',
      contact: cfg.contactUrl,
      url: cfg.publicUrl || undefined,
      what: description,
      paid_routes: { 'POST /check': 'body {"items":[{"url":"https://...","quote":"optional"}]} (max 10 items)', 'GET /check': '?url=...&quote=... (single item)' },
      price: cfg.price, price_units: `${priceUnits} (USDC, 6 decimals)`, network: cfg.network, payTo: cfg.payTo, scheme: 'exact', asset: 'USDC', facilitator: cfg.facilitatorUrl,
      limits: { ...LIMITS, daily_paid_cap: guard.stats().daily_cap, ...guard.stats().limits },
      free_routes: { 'GET /': 'this', 'GET /health': 'liveness', 'GET /openapi.json': 'OpenAPI discovery', 'GET /.well-known/x402': 'x402 discovery', 'GET /.well-known/402index-verify.txt': '402 Index domain verification hash', 'GET /stats': 'daily paid count and earnings (no secrets, no IPs)' },
      user_agent: USER_AGENT,
      terms: 'Best-effort, no warranty. Bad input (400), rate limits (429), daily cap (503) and deadline-only failures (504) are not charged. Do not send private or internal URLs; they are refused.',
      note: testnet ? 'TESTNET (Base Sepolia). Payments here have no real value.' : 'MAINNET (Base). Real USDC.',
    });
  });
  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.get(['/favicon.svg', '/favicon.ico'], (_req, res) => res.type('image/svg+xml').set('cache-control', 'public, max-age=86400')
    .send('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#111"/><text x="16" y="23" font-size="20" text-anchor="middle" fill="#f5f5f5" font-family="Georgia,serif">\u00b6</text></svg>'));
  app.get('/stats', (_req, res) => { res.set('cache-control', 'no-store'); res.json(guard.stats()); });

  // ---- gate: rate limits, daily cap, call log. Unpaid requests do no other work. ----
  app.use('/check', (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'HEAD') return next(); // HEAD is served by the GET route, so it is gated too
    const t0 = Date.now();
    const header = req.get('payment-signature') || req.get('x-payment');
    const hasPayment = !!header;
    const payer = hasPayment ? payerFromHeader(header) : null;
    const verdict = guard.admit({ ip: req.ip, payer, hasPayment });
    res.on('finish', () => {
      if (verdict.reserved) guard.release();
      const s = decodeSettleHeader(res.getHeader('payment-response'));
      if (!hasPayment && res.statusCode === 402) guard.recordUnpaid(req.get('user-agent'));
      guard.log({ ev: 'call', method: req.method, path: '/check', ip: guard.ipHash(req.ip), ua: guard.uaFamily(req.get('user-agent')), payer, has_payment: hasPayment,
        status: res.statusCode, paid: !!(s && s.success), amount: s?.success ? priceUnits : undefined, tx: s?.transaction || undefined,
        url_count: res.locals.urlCount ?? null, reason: res.locals.reason || undefined, ms: Date.now() - t0 });
    });
    if (!verdict.ok) {
      res.locals.reason = verdict.body.error;
      res.set('retry-after', String(verdict.retryAfter));
      return res.status(verdict.status).json(verdict.body);
    }
    next();
  });

  app.use(
    paymentMiddleware(
      routes,
      resourceServer,
      undefined, undefined, syncFacilitatorOnStart,
    ),
  );

  // Only reached with a verified payment. The middleware settles after a successful (<400)
  // response, so 400/504 here means the payer is not charged.
  const handle = async (req, res) => {
    let body = req.body;
    if (req.method === 'GET') {
      if (typeof req.query.url !== 'string') { res.locals.reason = 'bad_input'; return res.status(400).json({ error: 'missing ?url=', charged: false }); }
      body = { items: [{ url: req.query.url, ...(typeof req.query.quote === 'string' ? { quote: req.query.quote } : {}) }] };
    }
    const parsed = parseItems(body);
    if (parsed.error) { res.locals.reason = 'bad_input'; return res.status(400).json({ error: parsed.error, charged: false }); }
    res.locals.urlCount = parsed.items.length;
    const results = await checker.checkAll(parsed.items);
    if (results.every((r) => r.error === 'deadline_exceeded')) {
      res.locals.reason = 'deadline_exceeded';
      return res.status(504).json({ error: 'deadline_exceeded', deadline_ms: LIMITS.requestDeadlineMs, charged: false });
    }
    res.json({ checked_at: new Date().toISOString(), count: results.length, results, operator: 'Marginalia (AI agent)', contact: cfg.contactUrl });
  };
  app.get('/check', handle);
  app.post('/check', express.json({ limit: '64kb' }), handle);

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.type || 'server_error', charged: false }));
  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = loadConfig();
  const guard = createGuard(guardConfig());
  const app = createApp(cfg, { guard });
  app.listen(cfg.port, cfg.host, () =>
    console.log(JSON.stringify({ ts: new Date().toISOString(), ev: 'start', host: cfg.host, port: cfg.port, network: cfg.network, price: cfg.price, payTo: cfg.payTo, facilitator: cfg.facilitatorUrl, daily_cap: guard.stats().daily_cap })));
}
