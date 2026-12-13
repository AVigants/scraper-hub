# Slice 02 — Browser engine (direct exit)

Track: worker · Depends on: 01 · QA gate: `REPEAT=3 bash scripts/gate.sh`

## Goal
The worker runs `engine: "browser"` jobs with the full spec, clears challenges, and survives the browser failures
the alpha and serp-api already hit. Direct exit only.

## In scope
- `src/worker/browsers.ts`: puppeteer-real-browser loaded via `createRequire` (as Ducky does); browsers keyed by
  `(exit, headless)` with only `direct` for now; launched lazily, closed after `BROWSER_IDLE_MS` (300000) idle,
  recycled on a CDP timeout. Headful runs on Xvfb (one shared display per worker), never on Arthur's desktop.
  Chromium: `CHROME_PATH`, default `/usr/bin/chromium-browser`.
- A fresh tab per job; the browser's first tab is never used.
- The job pipeline from blueprint "Workers": SSRF re-check → tab setup → navigate → challenge handling → one retry on
  "execution context destroyed" → `wait.selector` (polled) → `script` → extras → classify → release with a 3 s bound
  → result.
- Tab setup: viewport (desktop 1366×900, mobile 390×844 with touch), user agent, headers (+ Accept-Language from
  `locale` unless a header sets it), cookies, timezone, geolocation (+ permission for the origin),
  `navigator.language(s)` from `locale`, resource blocking by type.
- Challenge handling (port from Ducky's `test-runner.ts`): the body decides (regex); wait up to `CHALLENGE_BUDGET_MS`
  (30000) while prb solves it; take the status from the real page; after one unsolved challenge on (exit, site),
  later ones on that pair wait ≤ 5 s; a 403/503 without markers gets one short re-read.
- Outcomes: `script` throws or returns non-JSON → `script_error`; script past `script_timeout_ms` → `timeout`;
  browser launch failure, crash or wedged CDP → `worker_error`.
- `worker_error` → the hub re-queues the job for free (doesn't consume `retry.count`), at most 3 times per job, then
  `failed`.
- Extras: `html` (`page.content()`), `headers` (main document response), `cookies` (page cookies after load),
  `console` (messages).
- Fixture additions: JS-rendered marker; content after 3 s; JS redirect on DOMContentLoaded; a challenge page that
  becomes the real page after 4 s (served as 200 and as 403); one that never clears; a page that never finishes
  loading; a page whose script throws; console logs; an image request the server logs; the header echo returning
  UA, Accept-Language and cookies.

## Out of scope
Proxy exits and contexts per UA (07), retry routing (05), labels from the exam (06).

## Acceptance criteria
- **AC-02.1** A JS-rendered marker shows up in `html` with `engine: "browser"` and not with `engine: "http"`.
- **AC-02.2** `script` → `result.data`; an async script awaiting 500 ms works; a throwing script → `script_error`
  with its message, not retried; returning a function or a DOM node → `script_error`; past `script_timeout_ms` →
  `timeout`.
- **AC-02.3** `wait.selector` on the 3 s page is found before the script runs; a selector that never appears →
  `timeout` after `selector_timeout_ms`.
- **AC-02.4** Settings reach the page (header echo + script checks): user agent, extra headers, cookies, `locale` →
  Accept-Language and `navigator.language`, `timezone` → `Intl.DateTimeFormat().resolvedOptions().timeZone`,
  `geolocation` → `navigator.geolocation`, `device: "mobile"` → viewport width 390 with touch.
- **AC-02.5** `block: ["image"]` → the fixture never receives the image request; without it, it does.
- **AC-02.6** A challenge clearing after 4 s → `ok`, a warning "bot check solved in ~4 s", `timings.challenge_ms`
  ≈ 4000, whether served as 200 or 403. Never clearing → `blocked` after the budget (test:
  `CHALLENGE_BUDGET_MS=3000`); the next one on the same site gives up within 5 s.
- **AC-02.7** A JS redirect on DOMContentLoaded → the result comes from the target page; `final_url` = target.
- **AC-02.8** A never-loading page → `timeout` within `wait.timeout_ms` + 2 s, and that slot runs the next job within
  5 s.
- **AC-02.9** `SLOTS=4` and 8 jobs → never more than 4 tabs in flight, all 8 done, one browser process.
- **AC-02.10** Trickle: 12 jobs, one every 700 ms, pages taking 3–4 s → in-flight peaks at ≥ 3 of 4 slots; all 12
  done.
- **AC-02.11** With `BROWSER_IDLE_MS=3000` the browser process is gone after 3 s idle and relaunches for the next job.
- **AC-02.12** SIGKILL the browser mid-job → that job is re-queued as `worker_error` and then succeeds; the worker
  process keeps running and launches a new browser. After the worker stops (SIGTERM), and after the test suite, no
  Chromium or Xvfb process it started remains (checked by PID). Stopping the worker during a browser launch leaves
  no orphan either.
- **AC-02.13** `navigator.webdriver` is `false` in pages; launch args contain
  `--disable-blink-features=AutomationControlled` and never `--no-sandbox`.
- **AC-02.14** Extras appear only when requested (`html`, `headers`, `cookies`, `console`).
- **AC-02.15** Headful jobs run on the worker's Xvfb display even when `DISPLAY` points at the desktop; one Xvfb
  process per worker, not one per launch.

- **AC-02.16** (added by Arthur, 2026-12-13) Every browser launch has a deadline: `LAUNCH_TIMEOUT_MS`, default 30 s,
  lower in tests. A launch that misses it ends `worker_error`. A Chromium that exits or fails to spawn during the
  launch fails it at once: listen for the process's `exit` and `error` events, don't wait out chrome-launcher's ~25 s
  DevTools polling. With `CHROME_PATH=/bin/false` a job's 4 attempts end `failed` / `worker_error` within 10 s in
  total; a hung launch (a fake binary that sleeps) ends `worker_error` within `LAUNCH_TIMEOUT_MS` + 2 s. A test that
  waits on a job stops as soon as the worker it depends on exits (fails, naming the exit), not when its own timeout fires.

## Traps
- The slot pool collapsed on a trickle (AC-02.10); keep-alives must really expire (AC-02.11).
- A tab with a timed-out navigation never settles its CDP calls → bounded release; the first tab is never used
  (AC-02.8).
- `domcontentloaded` races client-side redirects → one retry on "execution context destroyed" (AC-02.7).
- Closing a browser mid-launch orphaned Chromium → await the launch before closing (AC-02.12).
- `--no-sandbox` raises an infobar; Chromium 157 sets `navigator.webdriver` (AC-02.13).
- prb leaks one Xvfb per launch (AC-02.15); prb's async `targetcreated` throws an unhandled TargetCloseError, and the
  worker must survive it (AC-02.12).
- `waitForSelector` wedges on re-render → polled waits (AC-02.3).
- Kill Chromium by PID on close; self-heal after a crash (AC-02.12).
- After one unsolved challenge, later ones wait ≤ 5 s (AC-02.6).

## Reuse
`../serp-api/services/Browsers.js` (the most hardened launch / close / self-heal), `../ducky/src/templates/test-runner.ts`
(challenge logic, navStatus listener, settings → page, already TypeScript), `../scraperhub-worker/lib/Puppeteer.js` +
`../scraperhub-worker/src/engines.js` (release bounds, context-lost retry), `../clients/Puppeteer.js` (blocking).
