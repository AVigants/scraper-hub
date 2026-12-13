# Slice 10 — Chaos suite + 24 h soak

Track: all · Depends on: 07, 08, 09 · QA gate: `REPEAT=3 bash scripts/gate.sh` and `npm run chaos` 3 times

## Goal
Show that the hub and workers lose nothing, double nothing and leave nothing stuck under every failure in blueprint
"v1.00 exit criteria", and that they run 24 h with flat memory. Then v1.00 can be tagged.

## In scope
- `test/chaos/`: each scenario runs a real hub, 2 workers (4 slots each) and fixture sites, with 200+ jobs
  (bulk + priority, http + browser), injects its fault mid-run, then checks every ticket.
- The checker: every ticket ends in exactly one terminal state; every `ok` comes from exactly one applied attempt;
  nothing is `queued` or `running` past its deadline or lease; attempt counts stay within retry + worker-error
  limits; no orphan Chromium/Xvfb (by PID tree).
- Scenarios:
  1. hub SIGKILL mid-run, then restart;
  2. hub frozen 90 s with SIGSTOP / SIGCONT (like a laptop suspend: leases expire in bulk);
  3. worker SIGKILL mid-job;
  4. Chromium killed mid-job;
  5. 30 % of result POSTs get 502 from a fault proxy;
  6. a dead proxy exit (SOCKS shim killed);
  7. a site that crawls (1 byte/s, never finishes);
  8. malformed worker messages (bad JSON, unknown or stale `attempt_id`, missing fields, oversized body) → 400,
     and the job recovers through its lease.
- `npm test` runs a short form of each scenario (all under 3 minutes); `npm run chaos` runs the full ones.
- Soak harness `npm run soak -- --hours <h> (--fixtures | --list <file> --exits <file>) [--rate <jobs/min>]`:
  submits at a steady rate with a priority trickle, samples every minute (success rate, outcome mix, hub and worker
  RSS, open FDs, Chromium/Xvfb counts, queue depth per lane, priority wait), writes `output/soak/<ts>/samples.jsonl`
  and `report.md`.
- Baseline for the live soak: the alpha's success rate on the same list, from Ducky's BigQuery table
  `a-v-dev.ducky.scrapes` (read-only, on Arthur's go). Not from the Pi.
- Blueprint "v1.00 exit criteria" ticked with links to the evidence (chaos runs, soak report).

## Out of scope
Moving Ducky onto the hub (in `../ducky`, on Arthur's go), the Pi.

## Acceptance criteria

> Arthur, 2026-12-14: no LIVE run yet. The slice merges with its `LIVE=1` ACs written but skipped; they run in one LIVE
> pass at the very end, on Arthur's go. QA: a skipped LIVE AC is not a FAIL; check the test exists and skips cleanly.
- **AC-10.1** Every scenario: 0 lost, 0 doubled, 0 stuck, 0 orphans; `npm run chaos` green 3 times in a row.
- **AC-10.2** The checker catches real faults: with the lease sweeper disabled it reports stuck jobs; with result
  idempotency disabled it reports doubles (QA breaks each on purpose, then reverts).
- **AC-10.3** A 30-minute fixture soak (`--fixtures`, 2 workers, mixed jobs, priority trickle): hub and worker RSS
  grow < 10 % from minute 10 to minute 30; open FDs flat; Chromium/Xvfb counts never exceed the browser limits and
  are 0 after the workers stop; priority wait p95 ≤ 5 s under bulk load; 100 % `ok` on healthy fixtures.
- **AC-10.4** The soak report shows the samples per hour (or per 5 minutes for short runs) and the totals; a second
  run with the same arguments gives comparable numbers.
- **AC-10.5** `LIVE` soak (Arthur's go): 24 h on fedora with Ducky's DE list over Mullvad exits → flat memory,
  0 orphans, success rate at least the alpha's on the same list.
- **AC-10.6** `CLAUDE.md` documents how to run the chaos suite and both soak modes.

## Traps
- Pools and keep-alives fail on a trickle, not a burst: the soak has trickle phases.
- prb leaks Xvfb per launch: count by PID tree, not by name.
- A laptop suspend expires every lease at once (scenario 2).
- `pkill` patterns also match your own shell: stop processes by PID only.

## Reuse
`../serp-api/test/chaos.js` (fault injection, misbehaving SOCKS shims) and `../serp-api/scripts/soak.js` (per-minute RSS/Chromium/Xvfb samples, report), the fault proxy from slice 01, the SOCKS
shim from slice 07.
