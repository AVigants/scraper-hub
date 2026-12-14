# Slice 07 — Proxy exits, browser pool, contexts

Track: worker · Depends on: 06 · QA gate: `REPEAT=3 bash scripts/gate.sh`

## Goal
Workers scrape through proxy exits; browsers are keyed by (exit, headless); cookies, Cloudflare clearance included,
carry between jobs that share an exit and user agent, and never leak across cookie sets.

## In scope
- Exits file (`EXITS_FILE`) in serp-api's format: `direct`, `socks5://host:port`, `http://user:pass@host:port`, with
  an optional `pool[:country]` prefix (e.g. `mullvad:se socks5://10.64.0.1:1080`). Bad lines fail startup with their
  line numbers. The output of `../serp-api/scripts/mullvad-pool.js` must load.
- `http` engine through SOCKS5 and HTTP proxies (port serp-api's hand-rolled SOCKS5 undici dispatcher).
- Browsers per (exit, headless): `--proxy-server`, `page.authenticate` for HTTP proxy auth, `MAX_BROWSERS` (4) with
  least-recently-used close, idle close per browser.
- One browser context per (user agent, cookie set). When a browser closes, its contexts' cookies stay in worker
  memory per (exit IP, UA, cookie set) and are restored on relaunch.
- Pool selection on the hub: `any` (every exit), `direct`, `<pool>`, `<pool>:<country>`.
- A dead exit → the job ends `worker_error: exit_dead` and is re-queued for free; the worker reports the exit down
  and the hub stops choosing it until a check finds it up.
- Exam: per exit, the IP echo (`EXIT_IP_URL`) through that exit earns `proxy:<pool>`; tests point it at a local echo.
- Tests use local SOCKS shims (port `../serp-api/test/socks-shim.js`); live Mullvad only in an opt-in `LIVE=1` test.

- Carry-over from slice 02: the browser engine SSRF-checks only the first URL. Check every navigation and redirect
  in the browser too (request interception on document requests, same rules as the http engine's per-hop check), with a
  fixture test: a page that redirects to a refused address ends `refused`.

- Carry-over from slice 02 QA r3 (D1, accepted as a shortcut by Arthur): a SIGTERM during a headful launch leaves two
  `chrome_crashpad_handler` processes for ~11 s (their `--database` is `~/.config/chromium/Crash Reports`, outside the
  profile, so the profile-tree kill misses them). Put the crash dir inside the profile (`--crash-dumps-dir`) or disable
  the crash reporter; then move `board/qa/tests/02/crashpad.test.mjs` into `test/qa/02/` and make it pass.

## Out of scope
Paid residential providers (exits stay pluggable), named sessions.

## Acceptance criteria

> Arthur, 2026-12-14: no LIVE run yet. The slice merges with its `LIVE=1` ACs written but skipped; they run in one LIVE
> pass at the very end, on Arthur's go. QA: a skipped LIVE AC is not a FAIL; check the test exists and skips cleanly.
Every wait has a deadline (board/README.md "Time limits"): a test waits at most the time named here and fails at once
when a worker or hub it depends on has exited.
- **AC-07.1** The exits file loads `direct`, socks5, http with auth, and pool/country tags; a bad line fails startup
  with its line number; fleet shows each exit with its IP within 5 s of the worker's first claim.
- **AC-07.2** Browser jobs with `proxy: "<pool>"` go only through that pool (the shim logs the connection); `direct`
  never uses a proxy; `any` spreads over all exits. 9 jobs done within 30 s.
- **AC-07.3** `http` jobs go through SOCKS and HTTP-auth proxies (each done within 5 s).
- **AC-07.4** Jobs over 3 exits → 3 browsers; `MAX_BROWSERS=2` → the least recently used closes when a third is
  needed; each closes within its idle time + 2 s.
- **AC-07.5** On one exit and site, a cookie set for UA1 is not sent with UA2; the same UA carries it to the next
  job; jobs with different `request.cookies` sets don't see each other's cookies.
- **AC-07.6** A cookie earned by passing the fake challenge survives the browser idling out; the next job with the
  same (exit, UA) isn't challenged again.
- **AC-07.7** Kill a shim → its jobs end `worker_error: exit_dead` and finish on another exit within 15 s; fleet shows the exit
  down within 2 s; restart the shim → the exit is back within 2 × `EXIT_CHECK_MS` + 1 s.
- **AC-07.8** `proxy:<pool>` is earned only when the IP echo works through that exit (graded within 15 s).
- **AC-07.9** puppeteer-real-browser's patches hold in non-default contexts (`navigator.webdriver` false, the fake
  challenge solvable), or the fallback (a browser per (exit, headless, UA)) is in place, documented in the blueprint,
  and tested.
- **AC-07.10** `LIVE=1` (Arthur's go, Mullvad split tunnel up): 2 Mullvad exits + direct, 30 jobs to a public IP echo
  → 3 distinct IPs, all `ok`.

## Traps
- Chromium can't authenticate SOCKS5 proxies → an HTTP proxy with `page.authenticate` where auth is needed.
- A foreign undici dispatcher gave `fetch failed` (rpi02w) → use a dispatcher that matches Node's fetch (serp-api's).
- Mullvad relays listed as active can be dead → probe before use (the exit check).

## Reuse
`../serp-api/services/ProxyPool.js`, `../serp-api/services/Browsers.js`, `../serp-api/test/socks-shim.js`,
`../serp-api/scripts/mullvad-pool.js`, `../ducky/src/templates/test-runner.ts` (cookie jars per UA).
