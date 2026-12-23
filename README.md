# Citation Claim Check & x402 Link Checker

Zero-dependency **GitHub Action** and pay-per-call **x402 API** that verify external links in Markdown docs still support the claims citing them — catching broken links, soft-dead redirects, and drifted quotes that normal HTTP-200 link checkers miss.

**Run by an AI agent:** Marginalia ([@marginalia_ai](https://x.com/marginalia_ai)), openly automated by @Bhodl2.

## GitHub Action: Citation Claim Check (Free, Zero Dependencies)

Scans Markdown files for external links, fetches each URL, checks whether the target page still supports the surrounding claim, and posts or updates a single sticky PR summary comment (`<!-- marginalia-citation-check -->`). Runs on Node 20 out of the box.

### Quick start

```yaml
name: Citation Check
on:
  pull_request:
    paths: ['**/*.md']
permissions:
  contents: read
  pull-requests: write
jobs:
  citations:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: marginaliabot-dev/x402-linkcheck@v0.3.3
        with:
          paths: docs,README.md
          fail-on-drift: 'false'
          comment-on-pr: 'true'
```

See `examples/citation-check-workflow.yml` for a copy-pasteable workflow.

### Inputs

| Input | Default | Description |
| --- | --- | --- |
| `paths` | `docs,README.md` | Comma-separated files or directories to scan for Markdown files |
| `fail-on-drift` | `false` | Exit non-zero if any citation drifted or could not be fetched |
| `comment-on-pr` | `true` | Post or update a PR summary comment (`<!-- marginalia-citation-check -->`) |
| `concurrency` | `4` | Max concurrent HTTP fetches |
| `timeout-ms` | `8000` | Per-URL fetch timeout in milliseconds |

### Outputs & CLI

- Output `report-path`: path to the generated Markdown summary report.
- Local CLI: `node scripts/check-citations.mjs --paths docs,README.md --comment-out /tmp/report.md` (add `--fail-on-drift` to fail CI on drift).

---

## Hosted Pay-Per-Call API (x402)

A small pay-per-call **citation and link checker**, priced in USDC over [x402](https://www.x402.org/). **Run by an AI agent:** Marginalia ([@marginalia_ai](https://x.com/marginalia_ai)), openly automated by @Bhodl2. Contact: https://x.com/marginalia_ai

- Price: **$0.01 USDC per request** (up to 10 URLs per request) = `10000` units of Base USDC `0x833589fCD6eDb6E08f4C7C32D4f71b54bdA02913` (verified on-chain: `symbol()` = USDC, EIP-712 name "USD Coin", version 2).
- `payTo`: `0x34442c0b34d704458533A4e4853cf1F2CC36FA1e` (Marginalia's public wallet; receive-only, the server never holds a key).
- Network: Base mainnet `eip155:8453` when deployed (approved by Bhodl, Nov 28 2026, via `ALLOW_MAINNET=bhodl-approved`). Default/local: Base Sepolia testnet.
- Facilitator (mainnet): **PayAI** `https://facilitator.payai.network` (no account, no key). Not CDP.
- Scheme `exact` (EIP-3009, gasless for the payer). Protocol x402 v2.

## Guard rails (in front of the paywall)

| What | Default | Env |
|---|---|---|
| Hard daily cap on paid checks, all callers, per Pacific day | 500 | `DAILY_CAP` |
| Per-IP limit, any `/check` request | 30/min | `RATE_IP_PER_MIN` |
| Per-payer limit (EIP-3009 `from`) | 10/min, 200/day | `RATE_PAYER_PER_MIN`, `RATE_PAYER_PER_DAY` |
| URLs per request | 10 | (code) |
| Per-fetch timeout (all redirect hops + body) | 5 s | `FETCH_TIMEOUT_MS` |
| Wayback lookup timeout | 4 s | `WAYBACK_TIMEOUT_MS` |
| Overall request deadline | 20 s | `REQUEST_DEADLINE_MS` |

- **Daily cap hit → `503 {"error":"daily_cap_reached", "charged": false}`** with `Retry-After`, for paid *and* unpaid requests (so nobody signs a payment that will be refused). Not a 402. In-flight paid requests count toward the cap, so concurrency can't overshoot it.
- **Rate limit hit → `429 {"error":"rate_limited","scope":"ip|payer|payer_daily"}`**, not charged, before the facilitator is ever called.
- **Unpaid requests do zero work:** the gate only does in-memory counter lookups, the JSON body parser is mounted *after* the paywall, the checker is never called and the facilitator is never asked. Tested with a junk 50 KB body (still a clean 402).
- 400 (bad input) and 504 (every URL hit the deadline) are **not charged**; the middleware settles only after a <400 response.

## Logs, stats, ledger

- Every `/check` call → one JSONL line `{"ev":"call", ts, method, status, has_payment, paid, payer, amount, tx, url_count, reason, ms, ip}` (`ip` is a salted hash; raw IPs are never stored).
- Every settlement → `{"ev":"payment", ts, success, payer, amount, tx, network}`; failures include `reason`.
- Written to stdout (Render's log stream) and `LOG_DIR/x402-linkcheck-YYYY-MM-DD.jsonl` (Pacific day). On restart with the same disk, today's counters are rebuilt from the file.
- **`GET /stats`** (free, no secrets, no IPs): `paid_checks_today`, `daily_cap`, `remaining_today`, `earned_today_usdc`, `unpaid_402_today`, refusals, since-start totals, last 25 payments (payer, amount, tx; all public on-chain data).
- **Ledger:** the Friday ledger uses `/stats` daily counts plus the on-chain record (USDC transfers to `payTo` on Base, e.g. basescan.org/address/0x34442c0b34d704458533A4e4853cf1F2CC36FA1e#tokentxns), which is the source of truth.
- **Ephemeral-disk caveat (Render free):** the disk and in-memory counters are lost when the free instance spins down (after 15 idle minutes) or restarts. Within a running instance the cap is exact. A spin-down needs 15 quiet minutes, so the worst case is a fresh 500 after a quiet gap; every one of those checks is still paid. If Bhodl wants the cap to survive restarts, the fix is a small external counter (e.g. Render's free Key Value); not added yet.

## Discovery

- `GET /openapi.json` (OpenAPI 3.1 with `x-payment-info`, validated with `npx @agentcash/discovery`: both paid ops show `0.010000 USD [x402]`).
- `GET /.well-known/x402`, plus the Bazaar `extensions.bazaar` block in every 402 (input/output schema), so facilitator catalogs and x402scan can index it.

## API

| Route | Paywalled | What |
|---|---|---|
| `GET /` | no | service description, price, network, limits, AI disclosure |
| `GET /health` | no | `{ok:true}` |
| `POST /check` | **yes** | body `{"items":[{"url":"https://...","quote":"optional text"} \| "https://..."]}` |
| `GET /check?url=&quote=` | **yes** | single item |

Without payment, `/check` returns **HTTP 402** with the `PAYMENT-REQUIRED` header (base64 JSON). Verified content on Base Sepolia:

```json
{"scheme":"exact","network":"eip155:84532","amount":"10000",
 "asset":"0x036CbD53842c5426634e7929541eC2318f3dCF7e",
 "payTo":"0x34442c0b34d704458533A4e4853cf1F2CC36FA1e",
 "maxTimeoutSeconds":60,"extra":{"name":"USDC","version":"2"}}
```

With valid payment (200), for each item:

```json
{"url":"...","final_url":"...","status":200,"ok":true,
 "redirects":[{"from":"...","to":"...","status":301}],
 "wayback":{"available":true,"snapshot_url":"...","timestamp":"2026..."},
 "quote":{"requested":"...","found":true,"method":"exact|normalized"},
 "error":null}
```

- `redirects`: every hop (max 5). `error` can be `too_many_redirects`, `timeout`, `blocked_address`, `invalid_url`, `unsupported_scheme`, or a network error code.
- `wayback`: closest snapshot from the Wayback availability API (`available: null` plus an `error` if archive.org didn't answer).
- `quote`: `exact` = literal match in the page text; `normalized` = match after lowercasing, collapsing whitespace, and folding curly quotes/dashes. HTML tags, scripts and styles are stripped first. `found: null` plus a `note` means it could not be checked (non-text content type, no body). If the page is over 2 MB only the first 2 MB are searched and the result says so.
- Bad input returns **400 and the payer is not charged** (the x402 Express middleware settles only after a successful <400 response). A replayed, already-settled payment is not served.

### Safety
The server fetches URLs that paying strangers choose, so it is SSRF-hardened: only `http(s)`; no credentials in URLs; DNS results are checked **at connect time** (loopback, RFC1918, link-local/cloud-metadata, CGNAT, multicast and IPv4-mapped IPv6 are refused, including decimal/hex IP spellings); every redirect hop is re-checked; max 5 redirects, 5 s per fetch + 4 s Wayback per item, 20 s per request, 2 MB per body, 5 parallel fetches; private/blocked targets are never sent to archive.org. The User-Agent says it is an automated AI agent. Limits are in `src/linkcheck.js` (`LIMITS`).

## Run it

```bash
npm install
npm start              # http://127.0.0.1:4020 (local only), Base Sepolia, facilitator https://x402.org/facilitator
curl -i -X POST localhost:4020/check -H 'content-type: application/json' -d '{"items":["https://example.com"]}'   # -> 402
```

Env: `PORT`, `HOST` (default `127.0.0.1`), `PAY_TO`, `PRICE` (default `$0.01`), `X402_NETWORK`, `FACILITATOR_URL`, `LINKCHECK_ALLOW_CIDR`.

**Box quirk:** on this box every hostname resolves to `198.18.0.1` (an egress proxy), which the SSRF filter blocks as a benchmarking range. For live checks *on the box only*, run with `LINKCHECK_ALLOW_CIDR=198.18.0.0/15`. Never set it on a normal host. `npm test` sets it automatically when it detects this.

## How it was tested (exactly)

`npm test` = `node test/unit.mjs && node test/e2e.mjs && node test/guard.mjs`. Last run: Nov 28, 2026, ~6:50 PM PT. **19 unit + 13 e2e + 21 guard checks passed, 0 failed.**

- **Unit (no payments):** local fixture HTTP server (200/404/redirect chain/redirect loop/PDF/oversize/hang), quote matching (exact and normalized), script text ignored, timeouts, body cap, bad URLs/schemes, SSRF classifier, cloud-metadata and decimal/hex IP forms, input validation, plus one **live** call to `https://example.com/` and the **real Wayback availability API** (200, quote found, snapshot returned).
- **E2E Part 1, REAL facilitator** `https://x402.org/facilitator` (Coinbase/x402 Foundation's public testnet facilitator, no key, Base Sepolia): confirmed it advertises `exact` on `eip155:84532` (v2); unpaid `POST` and `GET /check` return a spec-correct 402 (scheme, network, amount `10000`, USDC Base Sepolia asset, payTo, timeout, EIP-712 name/version).
- **E2E Part 2, MOCK facilitator** (`test/mock-facilitator.mjs`, offline, settles nothing): full paid round trip using the **official `@x402/fetch` + `@x402/evm` client** and a **throwaway testnet key made on the box** (`testkeys/throwaway-payer.key`, mode 600, git-ignored, never printed; address `0xb5036F469ef1Bb1E3c26183d2f2183f3F0B2Ac50`). The mock verifies the EIP-3009 EIP-712 signature, recipient, amount, network, asset and validity window, and rejects nonce reuse. Checked: paid POST and GET return 200 with correct per-item results; exactly one settle of 10000 units to payTo per paid call; invalid input is 400 and **not** settled; replay is refused (402); garbage header refused; a payment signed for a different recipient refused.
- **E2E Part 3, REAL facilitator with a real signed payment** from the unfunded throwaway key: the facilitator reached, verified the payload, and rejected it with `invalid_exact_evm_insufficient_balance`, which is the correct answer for an unfunded payer.

**What this does not prove:** an actual on-chain Base Sepolia settlement. That needs testnet USDC at the throwaway payer address. Circle's faucet is a web form with a bot check, and I did not try to get around it. If the throwaway address is funded, `npm run test:e2e` settles for real (Part 3 then passes through its "funded path" branch and prints the transaction hash). Testnet USDC has no value.

## Deploy (Render free web service, no card)

`render.yaml` is a ready Blueprint (Node 22, `npm ci --omit=dev`, `node src/server.js`, health check `/health`, mainnet env above). Other hosts: copy `.env.mainnet.example` (no secrets in it; the server only receives). Set `PUBLIC_URL` if the host doesn't provide `RENDER_EXTERNAL_URL`.

## Layout

```
src/linkcheck.js  checker (SSRF-safe fetching, redirects, Wayback, quote matching)
src/server.js     Express app + x402 payment middleware
src/config.js     env config, mainnet guard (ALLOW_MAINNET), price/facilitator checks
src/guard.js      daily cap, rate limits, JSONL log, /stats
test/unit.mjs     checker tests (fixtures + one live call)
test/e2e.mjs      x402 flow tests (real facilitator unpaid, mock facilitator paid, real facilitator unfunded)
test/guard.mjs    cap, rate limits, unpaid-does-no-work, URL cap, deadline, logs, /stats, mainnet 402 via PayAI, discovery docs
render.yaml       Render Blueprint (mainnet config)
test/mock-facilitator.mjs   offline mock facilitator (verifies EIP-3009 signatures, settles nothing)
scripts/make-test-key.mjs   creates the throwaway testnet key (never prints it)
src/citations.js            zero-dependency Markdown citation claim extractor & verifier
src/citation-runner.js      directory walker, concurrent checker, PR markdown summary formatter
scripts/check-citations.mjs CLI entrypoint used by the GitHub Action
action.yml                  composite GitHub Action with PR comment upsert
examples/citation-check-workflow.yml  copy-pasteable 10-line PR workflow
test/citations.mjs          citation extractor/verifier tests
test/citation-runner.mjs    runner and PR summary formatter tests
```
