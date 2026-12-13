# Slice 05 — Exit IPs, ledger, pacing, retries

Track: hub + worker · Depends on: 02, 03 · QA gate: `REPEAT=3 bash scripts/gate.sh`

## Goal
The hub knows each worker's exit IPs and keys blocks and pacing on (exit IP, site): a blocked IP is benched for that
site only, every IP keeps a gap per site, and retries go where they can succeed.

## In scope
- Worker: reports `exits: [{ name, pool, country, public_ip }]` on every claim. Only `direct` exists until slice 07.
  `public_ip` comes from an external echo (e.g. `https://1.1.1.1/cdn-cgi/trace`) at start and every `EXIT_CHECK_MS`
  (1800000); `EXIT_IP_OVERRIDE` (tests only) fakes it.
- Table `exits`. `GET /v1/fleet` (client key) → workers, labels, exits with IPs, in-flight, queue depth per lane
  (JSON, not a dashboard).
- The hub picks the exit for each job and returns it with the claim: `{ attempt_id, job, exit }`.
- Ledger `(exit_ip, site)`: ok, fail, streak, benched_until. 3 `blocked` in a row → benched for `BENCH_MS`
  (3600000); `ok` resets the streak.
- Pacing in memory: after a start on (IP, site), the next start waits random(`pacing.gap_ms`), and at least the host
  rule's `gap_floor_ms`; in-flight per (IP, site) stays below `max_parallel` (default 1).
- Host rules: `GET / PUT / DELETE /v1/hosts/:site { gap_floor_ms, max_parallel, note }`.
- Claim eligibility per blueprint "Dispatch" step 3. When everything eligible is pacing-gated, the held claim wakes
  when the earliest gap opens.
- Retries: up to `retry.count` more attempts on outcomes in `retry.on`. `blocked` → that IP joins the job's
  `tried_by` and the retry needs another IP; other outcomes → any exit. `http_4xx`, `script_error`, `refused` never
  retry. Exhausted → `failed` with the last outcome and every attempt.
- `no_capable_worker`: every online exit (its worker claimed within `ONLINE_MS`, 120000) is benched on the job's site
  or in its `tried_by` → fail at once.

## Out of scope
Proxy exits (07), labels from the exam (06), BigQuery (08).

## Acceptance criteria
- **AC-05.1** `GET /v1/fleet` shows each worker's exits and public IPs; two workers with the same `public_ip` share
  one ledger and pacing identity.
- **AC-05.2** One worker, `SLOTS=4`, 6 jobs on site A with `gap_ms: [1000, 1000]` → starts ≥ 1000 ms apart (± 50 ms),
  never 2 in flight; jobs on site B run alongside.
- **AC-05.3** Two IPs → site A starts alternate between them, each IP keeping its own gap (about double throughput).
- **AC-05.4** Two workers sharing one IP → no two starts on site A from that IP within the gap.
- **AC-05.5** `PUT /v1/hosts/a.test { gap_floor_ms: 3000 }` → starts ≥ 3000 ms apart even with
  `gap_ms: [1000, 2000]`; `max_parallel: 2` → up to 2 in flight per IP; `DELETE` restores the defaults.
- **AC-05.6** 3 `blocked` in a row on (IP1, A) → IP1 benched on A (visible in fleet); A's jobs go to IP2 only; IP1
  still serves site B; an `ok` between blocks resets the streak.
- **AC-05.7** `blocked` on IP1 → the retry runs on IP2; `timeout` → retry on any exit; count exhausted → `failed`
  with the last outcome and every attempt listed; `retry.on` without `blocked` → no retry on a block; `http_4xx`,
  `script_error`, `refused` → no retry.
- **AC-05.8** A single IP benched on A (or every IP tried or benched) → the next A job fails `no_capable_worker` at
  once, not at its deadline.
- **AC-05.9** A priority job for a site in its gap starts when the gap ends (± 100 ms), before bulk jobs for that site.
- **AC-05.10** With only pacing-gated jobs queued, a worker sends at most 2 claims per gap opening (count claims over
  10 s).
- **AC-05.11** Ledger and host rules survive a hub restart; benches expire on time.
- **AC-05.12** The worker re-checks its public IP (test: small `EXIT_CHECK_MS` with a changing override); fleet shows
  the change.

## Traps
- A bench is only survivable with 2+ exits → with one, fail fast (AC-05.8).
- With N slots, a burned site could absorb N blocks before the bench lands → `max_parallel` 1 per IP by default.

## Reuse
`../scraperhub/server/src/scores.js` (ledger, pruning), `../serp-api/services/IpLedger.js` (cooldowns per exit).
