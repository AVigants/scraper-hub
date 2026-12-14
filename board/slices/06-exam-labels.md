# Slice 06 — Exam, labels, enrollment

Track: hub + worker · Depends on: 05 · QA gate: `REPEAT=2 bash scripts/gate.sh`

## Goal
Workers hold only the labels they passed an exam for; the hub works out what each job needs from its spec and
offers it only to workers that can run it. New boxes join with a token.

## In scope
- Hub fixture routes `/exam/*` (port from the alpha's `server/src/exam.js`): static, JS-rendered, delayed content,
  a redirect chain with a JS redirect, an accepted 404, a challenge that clears after 4 s, a header echo. Every exam
  puts a fresh nonce in the expected answers.
- Exam jobs = normal jobs in lane `exam`, pinned to (worker, exit), `max_age_s: 0`, never cached; graded by comparing
  results with the expected answers.
- Labels v1: `http`, `browser`, `headful` (`proxy:<pool>` comes in 07). Workers' declared `labels` are ignored from
  now on.
- Requirements derived from the spec: `engine: http` → `http`; `engine: browser` → `browser`; `headless: false` →
  `headful`; `proxy: <pool>` → `proxy:<pool>`; plus `requires`.
- Exam triggers: first claim (until graded the worker gets only exam jobs), every `EXAM_EVERY_MS` (86400000), a new
  worker version, `worker_error` with `browser_launch`, and 5 `network` failures in a row across ≥ 3 sites. A
  re-exam keeps the old labels until graded, except after a launch failure: then `browser` and `headful` go at once.
- A worker failing the static exam gets no labels and only exam jobs.
- `no_capable_worker` at submit: no online worker holds the labels the job needs → fail at once.
- Enrollment: `ENROLL_TOKEN` on the hub; `POST /v1/worker/enroll { name }` with `Authorization: Bearer <token>` → a
  worker key (shown once, hash stored). Re-enrolling a name replaces its key. No token configured → the route answers
  404. The worker enrolls by itself when it has `ENROLL_TOKEN` and no stored key, saves the key in its `DATA_DIR`,
  and reuses it after restarts.
- The worker's SSRF guard allows the hub's exam origin for exam jobs only.

## Out of scope
Cloudflare / Turnstile exam tests (they need a public zone), proxy labels (07).

## Acceptance criteria
Every wait has a deadline (board/README.md "Time limits"): a test waits at most the time named here and fails at once
when a worker or hub it depends on has exited.
- **AC-06.1** A fresh worker first gets only exam jobs; graded within 15 s of its first claim (http-only within 5 s), `GET /v1/fleet` shows its labels and exam time;
  a browser-capable worker earns `http`, `browser`, `headful`.
- **AC-06.2** Exam answers carry per-exam nonces (replaying an old answer fails); exam jobs never read or write the
  cache.
- **AC-06.3** A worker whose browser can't start (`CHROME_PATH=/nonexistent`) earns only `http` within 10 s; browser jobs never
  reach it; http jobs do (done within 5 s).
- **AC-06.4** Two workers (http-only, browser), 20 mixed jobs needing `http`, `browser`, `headful` or
  `requires: ["x"]` → none misrouted, all done within 60 s; the `requires: ["x"]` jobs fail `no_capable_worker` in the submit response.
- **AC-06.5** A browser job while only the http-only worker is online → `failed` / `no_capable_worker` within 1 s;
  with the browser worker online but busy → it stays queued.
- **AC-06.6** The browser starts failing after the exam → `worker_error: browser_launch`; `browser` and `headful` are
  removed within 1 s; the job goes to another capable worker for free and is done within 15 s; a re-exam runs; labels come back within 15 s
  of the flag file's removal. *Check:* `CHROME_PATH` = a wrapper script that execs Chromium while a flag file is absent and exits 1 while it
  exists, and a small
  `BROWSER_IDLE_MS` so the next job relaunches.
- **AC-06.7** (an http-only worker; a browser worker's re-exam takes ~4.5 s) 5 `network` failures in a row across 3 sites (closed ports on 127.0.0.1, 127.0.0.2, 127.0.0.3) → a
  re-exam runs within 5 s of the 5th failure (fleet shows a new exam time).
- **AC-06.8** A periodic or version-triggered re-exam keeps routing on the old labels until graded (re-exam graded within 15 s).
- **AC-06.9** Right token → key; wrong token → 401; no `ENROLL_TOKEN` → 404; re-enrolling → the old key gets 401 and
  the new one works; a worker's own enrollment persists its key and survives a restart without enrolling again (back online in fleet within 5 s).
- **AC-06.10** A normal job pointing at the hub's exam URL is refused by the worker (`refused`, within 5 s); exam jobs to it work.

## Changes earlier behaviour
- Declared labels are ignored and a fresh worker takes its exam first: tests that time a worker's first jobs start
  timing after a warm-up job.
- Jobs no online worker can run now fail `no_capable_worker` at submit: AC-03.8 (`requires: ["nope"]`) and AC-03.10
  (a priority job nobody can take) need a capable worker that is busy (as in AC-06.5) to keep jobs queued, or assert
  the new outcome.

- Lead, 2026-12-14 (dev r1 questions):
  - `no_capable_worker` at submit applies only while at least one worker is online; with none online the job queues
    (a hub restart or submit-before-claim tests must not fail jobs). An ungraded worker counts as capable. Accepted.
  - Hub knob `EXAM_OFF=1` (skip the exam, trust declared labels) for earlier tests' harnesses, like slice 05's
    `MAX_PARALLEL`; slice 06's own tests run with the exam on. Accepted.

## Traps
- An alpha worker with a dead browser looked alive for 4 days while failing every job (X auth) → AC-06.3, AC-06.6.
- A MITM'd network failed every https site → AC-06.7.

## Reuse
`../scraperhub/server/src/exam.js` (tests, pages, grading, re-exam), `../scraperhub/server/src/auth.js` (enrollment).
