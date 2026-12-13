# Slice 04 — Cache and in-flight dedup

Track: hub · Depends on: 03 · QA gate: `REPEAT=2 bash scripts/gate.sh`

## Goal
Identical work is done once: a result is reused for up to `max_age_s` (24 h by default, per entry), and identical
jobs in flight share one execution.

## In scope
- `identity(spec)` in `src/contract`: sha256 over the canonical form of normalized url, engine, browser, request,
  wait, script, return, proxy, accept_status (blueprint "Identity"). URL normalization: lowercase scheme and host,
  default port removed, fragment removed, query kept as is.
- Cache read on submit: the newest `ok` result for the identity with age ≤ `max_age_s` → the ticket is born `done`
  with `cached: true` and `age_s`. `max_age_s: 0` skips the read.
- Only accepted results are cached.
- In-flight dedup: an identical job queued or running → the new ticket joins that execution, and every joined
  ticket gets the result. A priority ticket joining a queued bulk execution moves it to the priority lane (the cap
  counts the priority ticket).
- Cancel with dedup: cancelling one joined ticket leaves the execution running for the others; cancelling the last
  one cancels the queued execution.
- Retention: `RETENTION_HOURS` (72) deletes old jobs, attempts, results and extras files; never queued or running ones.

## Out of scope
Serving a superset (a cached result with html for a request without it): `return` is part of the identity.

## Acceptance criteria
- **AC-04.1** Same spec with keys reordered, defaults written out vs left implicit, or host case / default port /
  fragment differences → same identity. A change to script, headers, cookies, return, proxy, accept_status or engine
  → different. A change to tags, priority, retry, client_ref, max_age_s, deadline_s or pacing → same.
- **AC-04.2** An identical submit within `max_age_s` → `done`, `cached: true`, `age_s ≥ 0`, the same result, no new
  attempt.
- **AC-04.3** `max_age_s: 0` → a new scrape, stored; the next default submit hits the new result. `max_age_s: 1`
  against a 2 s old result → miss.
- **AC-04.4** Age is per entry: with `max_age_s: 3`, a result scraped at T is served at T + 2 s and missed at
  T + 4 s; the result that miss produces is then served for its own 3 s. A job without `max_age_s` stores 86400.
- **AC-04.5** After `http_4xx`, `blocked` or `timeout`, an identical submit runs again. An accepted 404 is cached.
- **AC-04.6** 10 identical submits while the first is queued → 10 tickets, exactly 1 attempt, all 10 `done` with the
  same result; also across two clients, each seeing only its own tickets.
- **AC-04.7** An identical priority submit while the bulk execution is queued → it starts before older bulk jobs, and
  the priority cap counts it.
- **AC-04.8** Cancelling 1 of 3 joined tickets → the other 2 complete; cancelling all 3 → the execution is cancelled
  and never dispatched.
- **AC-04.9** With a tiny `RETENTION_HOURS`, old rows and extras files are deleted, the cache can't serve them, and
  queued or running jobs are untouched.
- **AC-04.10** Client B gets 404 for client A's ticket ids, even when they share an execution.

## Changes earlier behaviour
- Identical specs now share one execution, and a repeat within `max_age_s` comes from the cache. Earlier tests that
  submit identical specs and expect separate scrapes need unique URLs.

## Traps
- The alpha's `force_refresh` evicted a good capture before it had a replacement → `max_age_s: 0` never deletes the
  old result; only a successful new one replaces it.
