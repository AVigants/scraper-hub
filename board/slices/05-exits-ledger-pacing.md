# Slice 05 — Exit IPs, ledger, pacing, retries

Track: hub + worker · Depends on: 02, 03 · QA gate: `REPEAT=3 bash scripts/gate.sh`

## Goal
The hub knows each worker's exit IPs and keys blocks and pacing on (exit IP, site): a blocked IP is benched for that
site only, every IP keeps a gap per site, and retries go where they can succeed.

## In scope
- Worker: reports `exits: [{ name, pool, country, public_ip }]` on every claim. Only `direct` exists until slice 07.
  `public_ip` comes from an IP echo, `EXIT_IP_URL` (default `https://1.1.1.1/cdn-cgi/trace`; the body is an `ip=`
  line or a bare IP), at start and every `EXIT_CHECK_MS` (1800000). Tests point `EXIT_IP_URL` at a local echo that
  answers whatever IP they choose.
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
- No exit left: a new job for a site benched on every online exit (its worker claimed within `ONLINE_MS`, 120000)
  fails `no_capable_worker` at once; a job whose retry has no untried, unbenched exit left ends `failed` with its
  last outcome at once.

- Carry-over from slice 01 QA (N1): node's `fetch` throws on a 407 response, so the http engine reports a target's
  407 as `network` instead of `blocked`. Map it to `blocked` (blocked outcomes drive exit rotation here) and add a
  fixture `/status/407` test.

## Out of scope
Proxy exits (07), labels from the exam (06), BigQuery (08).

## Acceptance criteria
Every wait has a deadline (board/README.md "Time limits"): a test waits at most the time named here and fails at once
when a worker or hub it depends on has exited.
- **AC-05.1** Within 2 s of a worker's first claim, `GET /v1/fleet` shows its exits and public IPs; two workers with the same `public_ip` share
  one ledger and pacing identity.
- **AC-05.2** One worker, `SLOTS=4`, 6 jobs on site A with `gap_ms: [1000, 1000]` → starts ≥ 1000 ms apart (± 50 ms),
  never 2 in flight; jobs on site B run alongside. All 6 done within 8 s.
- **AC-05.3** Two IPs → site A starts alternate between them, each IP keeping its own gap (about double throughput): 6 jobs with `gap_ms: [1000, 1000]` done within 5 s.
- **AC-05.4** Two workers sharing one IP → no two starts on site A from that IP within the gap; 4 jobs done within 6 s.
- **AC-05.5** `PUT /v1/hosts/a.test { gap_floor_ms: 3000 }` → starts ≥ 3000 ms apart even with
  `gap_ms: [1000, 2000]`; `max_parallel: 2` → up to 2 in flight per IP; `DELETE` restores the defaults.
- **AC-05.6** 3 `blocked` in a row on (IP1, A) → IP1 benched on A (visible in fleet within 1 s of the 3rd result); A's jobs go to IP2 only; IP1
  still serves site B; an `ok` between blocks resets the streak.
- **AC-05.7** `blocked` on IP1 → the retry runs on IP2, starting within 2 s; `timeout` → retry on any exit; count exhausted → `failed`
  with the last outcome and every attempt listed; `retry.on` without `blocked` → no retry on a block; `http_4xx`,
  `script_error`, `refused` → no retry.
- **AC-05.8** One IP: a `blocked` job ends `failed` / `blocked` after one attempt (no other IP to retry on) within 3 s, not at
  its deadline; once that IP is benched on A, a new A job fails `no_capable_worker` in the submit response.
- **AC-05.9** A priority job for a site in its gap starts when the gap ends (± 100 ms), before bulk jobs for that site.
- **AC-05.10** With only pacing-gated jobs queued, a worker sends at most 2 claims per gap opening. *Check:* count
  its claim requests over 10 s with a counting proxy between worker and hub (like the slice 01 fault proxy).
- **AC-05.11** Ledger and host rules survive a hub restart (hub listening again within 5 s); a bench expires within 1 s
  of its end time (test with a short bench).
- **AC-05.12** The worker re-checks its public IP every `EXIT_CHECK_MS`: with a small value and `EXIT_IP_URL` on a
  local echo whose answer the test changes, fleet shows the new IP within 2 × `EXIT_CHECK_MS` + 1 s.

- Lead, 2026-12-14 (slice 05b): pacing is enforced at dispatch; the site sees a request after the worker's hand-off
  (60–120 ms jitter under load). Tests that measure starts at the fixture site allow 150 ms below the gap (not 50 ms);
  tests that read the hub's dispatch times keep 50 ms. `shortcut:` in the dispatcher: site-side spacing can be up to
  the hand-off jitter short of the gap; upgrade if a target ever needs exact spacing (worker-side `start_after`).

## Changes earlier behaviour
- Pacing: one site's starts per IP are spaced by `gap_ms` (default 1–3 s) and capped at `max_parallel` 1. Tests that
  time several jobs on one fixture site (AC-02.9, AC-02.10, AC-03.4, AC-03.9 and similar) set
  `pacing: { gap_ms: [0, 0] }` and, where they need parallel tabs, a host rule with a higher `max_parallel`.
- Retries: `timeout`, `network`, `http_5xx` and `blocked` now retry (default `retry.count` 2). Tests that expect one
  attempt (AC-01.4 and similar) set `retry: { count: 0 }`.
- Lead, 2026-12-13: instead of a host rule per test hub, test harnesses may start hubs with env `MAX_PARALLEL` (default
  `max_parallel` for sites without a rule; real default 1) and `BENCH_MS`, and workers with `EXIT_IP_URL` on a closed
  port. `test/exits.test.ts` keeps the real defaults.

## Traps
- A bench is only survivable with 2+ exits → with one, fail fast (AC-05.8).
- With N slots, a burned site could absorb N blocks before the bench lands → `max_parallel` 1 per IP by default.

## Reuse
`../scraperhub/server/src/scores.js` (ledger, pruning), `../serp-api/services/IpLedger.js` (cooldowns per exit).
