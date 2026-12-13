# Slice 01 — Tracer bullet: one job end to end (http engine)

Track: core · Depends on: 00 · QA gate: `REPEAT=3 bash scripts/gate.sh`

## Goal
Submit one job → a worker claims it, fetches the page with the `http` engine and posts the result → the client
reads it. This fixes the contract (`src/contract`), the hub ↔ worker protocol, leases and idempotent results.

## In scope
- `src/contract`: zod schemas for the full job spec (blueprint "Job spec": every field, default and limit,
  `.strict()`), the result, and the worker messages (claim, lease, result). Fields later slices act on are validated
  and stored now.
- Hub tables: `jobs`, `attempts`, `results`, `workers (id, name, key_hash, labels, version, last_seen)`. The key CLI
  gains `worker <name>`.
- Client routes: `POST /v1/jobs` (single job; batches are slice 03) → 202 `{ id, status: "queued" }`;
  `GET /v1/jobs/:id`; `DELETE /v1/jobs/:id`.
- Job id = ULID (or another sortable unique id), never a hash of the URL.
- Worker routes: `POST /v1/worker/claim { free, labels, version }` → `{ jobs: [{ attempt_id, job }] }` (answers at
  once; long-poll is slice 03); `POST /v1/worker/lease { attempt_ids }`; `POST /v1/worker/result` (accepts
  `Content-Encoding: gzip`).
- Dispatch v0: the oldest queued job whose engine the worker declares (`labels` contains `http` / `browser`).
  Declared labels are temporary: slice 06 replaces them with exam-verified ones.
- Leases: `LEASE_MS` 60000, renewed by the worker every 15 s; a sweeper puts jobs with expired leases back to
  `queued` and marks that attempt `lost`.
- Idempotent results: a result for an unknown, stale or already-applied `attempt_id` changes nothing and answers 200
  `{ applied: false }`.
- Extras (`html`, `headers`) stored gzipped under `DATA_DIR/extras/`, returned inline by `GET`.
- SSRF guard at submit (port the alpha's `server/src/validate.js`): http(s) only, no credentials in the URL, no
  private or reserved targets (RFC 1918, loopback, link-local incl. 169.254.169.254, CGNAT 100.64/10, multicast,
  `::1`, `fc00::/7`, `fe80::/10`), checked after DNS. `SSRF_ALLOW_HOSTS` (comma list of host names,
  default empty, matched before DNS) exists for tests only; hub and worker each read their own.
- Worker (`src/worker`): env `HUB_URL`, `WORKER_KEY`, `WORKER_NAME`, `SLOTS`. Loop: claim → run → post the result
  (gzip; retries on 5xx/network with backoff, same `attempt_id`), renewing leases while running. SSRF re-check
  before fetching (port `../scraperhub-worker/lib/Validate.js`).
- `http` engine: native fetch with the spec's headers, cookies and user agent, `wait.timeout_ms`, redirects
  followed. Classification: status in `accept_status` → `ok`; block-shaped status (401, 402, 403, 407, 429) or a
  challenge body → `blocked`, always, even when listed in `accept_status`; other 4xx → `http_4xx`; 5xx →
  `http_5xx`; timeout → `timeout`; DNS / refused / reset / TLS → `network`; SSRF re-check refused → `refused`.
- No retries yet (slice 05): every outcome except `lost` is final.
- Fixture site `test/fixtures/site.ts` (port 0): a static page with a marker, `/status/:code`, `/slow?ms=`,
  `/challenge` (Cloudflare-style "Just a moment…" body, served as 200 and as 403), a redirect chain, a header echo,
  a 5 MB page.

## Out of scope
Browser engine, batches, priority, long-poll, cache, retries, exits, exam, BigQuery.

## Acceptance criteria
- **AC-01.1** Invalid jobs → 400 with field-level reasons: missing url; `ftp://`; credentials in the URL; each
  private range above, plus a hostname that resolves to 127.0.0.1; `engine: "http"` with `script`; an unknown
  top-level field; `script` > 256 KB; more than 10 tags.
- **AC-01.2** `GET` shows the stored spec with every default from the blueprint table filled in.
- **AC-01.3** Happy path (hub + 1 worker with `SLOTS=2` + fixture): submit `{ url: <fixture>/static, engine: "http" }`
  → 202; within 5 s `GET` shows `done`, `outcome: "ok"`, `http_status: 200`, `html` containing the marker,
  `final_url`, ISO 8601 UTC `scraped_at`, `timings.total_ms > 0`, `worker` = the worker's name, one entry in
  `attempts`.
- **AC-01.4** Classification on the fixture: 404 → `failed` / `http_4xx`; 500 → `http_5xx`; 403 → `blocked`;
  200 + challenge body → `blocked`; `accept_status: [404]` + 404 → `ok`; `accept_status: [403]` + 403 → still
  `blocked`; `/slow` beyond `wait.timeout_ms` → `timeout`; a closed port → `network`.
- **AC-01.5** With no script the result carries `html`; `return: ["headers"]` gives lowercased headers and no html.
- **AC-01.6** Lease recovery: SIGKILL the worker during `/slow?ms=30000` (test sets `LEASE_MS=2000`) → the job is
  `queued` again within ~2 s and a second worker completes it; `attempts` shows `lost`, then `ok`.
- **AC-01.7** The same result posted twice → the second answers `{ applied: false }` and the job is unchanged; a
  result for an expired attempt that was re-dispatched → `{ applied: false }`.
- **AC-01.8** A 5 MB html result posted gzipped is stored and returned intact (sha256 equal).
- **AC-01.9** A fault proxy between worker and hub answers 502 to the first two result POSTs → the worker retries
  with the same `attempt_id`; the job ends `done` with exactly one `ok` attempt.
- **AC-01.10** `DELETE` on a queued job → `cancelled`, never dispatched; on a running or finished job → 409.
- **AC-01.11** A client key on worker routes and a worker key on client routes → 401/403; unknown job id → 404; a
  client reading another client's job → 404.
- **AC-01.12** Worker SSRF re-check: hub with `SSRF_ALLOW_HOSTS=127.0.0.1,localhost`, worker with
  `SSRF_ALLOW_HOSTS=127.0.0.1` → a job for `http://localhost:<fixture port>/static` passes the hub and ends
  `refused`; the fixture logs no request; no retry.
- **AC-01.13** Hub killed with one job queued and one running → after restart the queued one dispatches and the
  running one comes back once its lease expires; nothing lost.
- **AC-01.14** Every timestamp on the wire is ISO 8601 UTC.

## Changes earlier behaviour
- The worker stub is replaced by the real worker (In scope: Worker, AC-01.3). `test/qa/00/scaffold.test.mjs`
  "worker stub exits non-zero with \"not built yet\"" becomes: the worker started with no env exits non-zero and
  says `HUB_URL is required`.
- `config()` gains fields (`leaseMs`, `ssrfAllowHosts`): tests that compare the whole config object add them.

## Traps
- Big result POSTs through Cloudflare came back 502 → idempotent retries (AC-01.9).
- Locale-formatted dates on the wire broke a caller → ISO only (AC-01.14).
- Routing tests passed on the wrong worker because ids were URL hashes → ULIDs; tests that assert routing pin the job.

## Reuse
`../scraperhub/server/src/validate.js` (SSRF), `../scraperhub/server/src/queue.js` (sweeper),
`../scraperhub-worker/lib/Validate.js`, `../scraperhub-worker/lib/Fetch.js`, `../scraperhub-worker/src/engines.js`
(outcome classification, challenge markers).
