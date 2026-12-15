# ScraperHub v1 — Blueprint

Status 2026-12-13: design agreed in discussion with Arthur. Built so far: slices 00 to 07 (see `CLAUDE.md`). The alpha (`../scraperhub`,
`../scraperhub-worker`, live on the Pi) stays untouched until its callers move.

## What it is

The scraping service Arthur's products call. A caller submits jobs: a URL plus how to scrape it (browser
settings, headers, cookies, what to wait for) and optional JavaScript that runs in the loaded page and returns
data. The hub queues the jobs, hands each one to a worker that can run it, paces requests per site per exit IP,
retries, caches, and logs every attempt to BigQuery. Workers are Arthur's own machines (and their proxy exits)
running a real browser.

First caller: Ducky (≈ 10 projects × 10k URLs; previews must start at once). Then conradseo and others.

Not in scope: outside customers, a SERP API (that is `../serp-api`), scheduling, a dashboard.

## Decisions (Arthur, 2026-12-13)

- Own machines only, from different IPs. Not commercial. Caller JavaScript is trusted: callers and workers are both ours.
- TypeScript everywhere, one repo. Hub = NestJS 12 (copied from `../temp/nice-ui`), worker = plain TypeScript.
- Hub runs locally on fedora for now. No Pi deploys. Tests run here.
- Cache on by default, 24 h per entry: a result scraped at 13:37 is served until 13:37 the next day.
- No dashboard. Every attempt goes to BigQuery; Grafana reads it when needed.
- Two queues: bulk (1000 jobs in → 1000 tickets out, the caller waits) and a deliberately short priority lane with a per-client cap.
- The entrance exam stays: workers hold only the capability labels they passed; the hub works out what a job needs from its spec and offers it only to workers that can run it.
- Volume is not a design constraint: scale by adding workers or proxy exits.
- Callers decide *when* (their own cron); the hub decides *how*.

## Kept from the alpha (settled, don't relitigate)

- **Pull, not push.** Workers ask for work; the hub picks a job for that worker. That is what lets it route around
  an exit IP that is blocked on a site. No broker: a broker can't route around a consumer.
- **The hub routes, the worker paces.** Which job and which exit = hub (it sees the fleet and every site's history).
  How many at once = worker (its RAM, its cores).
- **Key = identity.** Never a name taken from the request body.
- **The body decides, not the status.** Cloudflare serves challenges as 200, 403 and 503.
- **SSRF checks on both sides.** Hub at submit, worker again before fetching (DNS can change in between, and workers sit in home LANs).
- **State lives in storage.** In-memory structures are rebuilt from SQLite at boot; a restart loses nothing.

## Architecture

```
callers (Ducky, conradseo, agents)
   │  REST /v1 + MCP, Bearer client key
   ▼
HUB   Nest 12 on fedora, 127.0.0.1:3060 (BIND=<tailnet ip> lets remote workers in)
   ├─ SQLite (WAL)   jobs, attempts, results, workers, exits, ledger, host rules, BigQuery outbox
   ├─ data/extras/   gz files: html / headers / cookies / console, only when a job asks for them
   ├─ dispatch       claim(): lane → labels → per-site queues → exit choice (bench, pacing)
   ├─ exam           fixture pages + pinned exam jobs → labels
   └─ bq exporter    outbox → insertAll every 60 s
   ▲
   │  POST /v1/worker/claim (long-poll) · /lease · /result, Bearer worker key
   │
WORKERS   container, TS: N slots, browsers keyed by (exit, headless), contexts per (UA, cookie set)
```

## Job spec (contract v1)

One zod schema in `src/contract` validates on submit (hub) and on claim (worker), and generates OpenAPI and the
MCP tool input.

```jsonc
POST /v1/jobs            // one job, or { "jobs": [ ... ] } up to 1000
{
  "url": "https://www.pkwteile.de/...",
  "engine": "browser",
  "browser": { "headless": false, "device": "desktop", "user_agent": null,
               "locale": "de-DE", "timezone": "Europe/Berlin", "geolocation": null,
               "block": ["image", "font", "media"] },
  "request": { "headers": {}, "cookies": [] },
  "wait":    { "until": "domcontentloaded", "timeout_ms": 30000, "selector": ".price", "selector_timeout_ms": 10000 },
  "script":  "(async () => ({ price: ... }))()",
  "script_timeout_ms": 15000,
  "return":  [],
  "proxy":   "any",
  "accept_status": ["2xx"],
  "retry":   { "count": 2, "on": ["timeout", "network", "blocked", "http_5xx"] },
  "pacing":  { "gap_ms": [1000, 3000] },
  "max_age_s": 86400,
  "priority": "bulk",
  "deadline_s": null,
  "requires": [],
  "tags": { "project": "ducky-de", "scraper": "S3@v1", "extractor": "E2@v5" },
  "client_ref": "ducky:run42:row17"
}
```

| Field | Default | Notes |
|---|---|---|
| `url` | required | http(s) only, SSRF-checked, ≤ 8 KB |
| `engine` | `browser` | `http` = plain fetch: no `script`, no `browser` block |
| `browser.headless` | `false` | headful under Xvfb: Ducky's DE sites answer headless with 403, and the alpha ran headful in production |
| `browser.device` | `desktop` | `mobile` = 390×844 touch viewport |
| `browser.user_agent` | `null` | null = the browser's own |
| `browser.locale` / `timezone` / `geolocation` | none | locale also sets Accept-Language unless a header does |
| `browser.block` | image, font, media | resource types only; analytics stay on (they can feed what a script reads) |
| `request.headers` / `cookies` | none | |
| `wait.until` | `domcontentloaded` | or `load`, `networkidle2` |
| `wait.selector` | none | polled after load, before `script` |
| `script` | none | an expression evaluated in the page; a promise is awaited; must return JSON → `result.data` |
| `return` | `[]` with a script, `["html"]` without | extras: `html`, `headers`, `cookies`, `console` |
| `proxy` | `any` | `any` = any exit the worker has; `direct`; `<pool>`; `<pool>:<country>`. Pin a pool when geo matters |
| `accept_status` | `["2xx"]` | numbers and/or classes; an accepted 404 is a result (and caches) |
| `retry.count` / `on` | 2 / timeout, network, blocked, http_5xx | the caller's budget; the hub picks where each retry runs |
| `pacing.gap_ms` | `[1000, 3000]` | random gap per (exit IP, site) after each start; a host rule can set a floor |
| `max_age_s` | 86400 | accept a cached result up to this age; 0 = always fresh |
| `priority` | `bulk` | `priority` = the short lane, capped per client |
| `deadline_s` | bulk 48 h, priority 300 s | past it → `failed: deadline` |
| `requires` | `[]` | extra labels; the hub derives the usual ones itself |
| `tags` | `{}` | ≤ 10 string pairs, copied to BigQuery |
| `client_ref` | none | unique per client: the same ref returns the same ticket (safe client retries) |

**Identity** (cache and in-flight dedup) = sha256 of the canonical form of the fields that change the output:
normalized url, engine, browser, request, wait, script, return, proxy, accept_status. Not retry, pacing,
priority, deadline, tags, client_ref, max_age_s (also not `requires` or `script_timeout_ms`). Built (slice 04): `return`,
`accept_status` and `browser.block` count as sets (order is ignored); URL normalization = scheme and host lowercase,
default port and fragment removed, query kept as is. Header-name case and cookie order are not normalized (a missed
dedup, never a wrong one).

## Result

```jsonc
GET /v1/jobs/:id[?wait=60]
{
  "id": "01J…", "batch_id": "01J…",
  "status": "done",                                  // queued | running | done | failed | cancelled
  "lane": "bulk", "created_at": "…", "finished_at": "…", "deadline_at": "…",
  "cached": false, "age_s": 0,
  "result": {
    "outcome": "ok", "http_status": 200, "final_url": "…", "scraped_at": "…",
    "data": { "price": 17.8 },
    "html": "…", "headers": {}, "cookies": [], "console": [],   // only the requested extras
    "warnings": ["bot check solved in 5.1 s"],
    "timings": { "queue_ms": 0, "nav_ms": 0, "challenge_ms": 0, "script_ms": 0, "total_ms": 0 },
    "worker": "fedora", "exit": "mullvad:se-got"
  },
  "error": null,                                     // { class, message } when failed
  "attempts": [ { "n": 1, "worker": "…", "exit": "…", "outcome": "timeout", "took_ms": 0 } ]
}
```

All timestamps are ISO 8601 UTC (alpha bug: locale-formatted dates on the wire broke a caller).

## Outcomes and retries

| Outcome | Meaning | Retried | Strikes the ledger |
|---|---|---|---|
| `ok` | loaded, status accepted, script returned | — | — |
| `blocked` | block-shaped status (401, 402, 403, 407, 429) or challenge body, unsolved challenge; always, even when the status is in `accept_status` | yes, on another exit IP | yes (exit IP × site) |
| `refused` | the worker's SSRF re-check refused the target (e.g. its DNS now points at a private address) | no | no |
| `timeout` | navigation, selector or script deadline | yes, any exit | no |
| `network` | DNS, refused, reset, TLS | yes, any exit | no |
| `http_4xx` / `http_5xx` | status not accepted and not block-shaped | 5xx yes, 4xx no | no |
| `script_error` | the script threw or returned non-JSON | no (the caller's bug) | no |
| `worker_error` | browser didn't launch, crashed, exit dead | free re-run elsewhere, max 3 | no; the worker loses labels → re-exam |
| `no_capable_worker` | no online worker has the labels, or every exit is benched on the site | — | — |
| `deadline` / `cancelled` | | — | — |

`network` failures in a row across different sites from one worker (a MITM'd network, as with the alpha's
"genuine Segay") are a worker problem, not a site problem → re-exam.

## Lanes, tickets, waiting

- **Bulk** (default): first in, first out. A batch submit returns one `batch_id` and a ticket per job; rejected
  items come back with their index and reason, and the rest are accepted.
- **Priority**: always handed out before bulk. Capped per client (waiting + running, default 5, `key client --priority-cap n`) and in total
  (default 20, `PRIORITY_CAP_TOTAL`). Over the cap → `429 { error: "priority_full", retry_after }`, never a silent move to bulk; inside a batch the
  item comes back in `rejected` with `error: "priority_full"`.
- **Exam** jobs go before both, pinned to one worker.
- **Fast results:** workers' claim requests are held open up to 25 s (long-poll), so a job starts the moment it
  is submitted if a slot is free. `POST /v1/jobs?wait=60` (single job) and `GET /v1/jobs/:id?wait=60` hold until
  done or the timeout (clamped to 90 s, under Cloudflare's 100 s in case the hub goes behind a tunnel later): 200 with the
  result when the job is final, otherwise 202 with its current status. `?wait` on a batch submit, or a non-numeric / negative value → 400.
  A claim is held only while the worker is idle (`hold_ms` in its claim; the hub holds `min(hold_ms, CLAIM_HOLD_MS)`): a worker with a job
  running polls every `POLL_MS`, because it must keep renewing leases and notice slots that free up. A worker that hangs up loses its held claim
  (no job is handed to a dead connection); a stopping hub answers held claims with 503.
- Priority skips the queue, never the pacing: a preview that gets the IP blocked helps nobody.
- If BigQuery shows priority waits are too long, add one reserved priority slot per worker.

## Cache

- Per entry: a result is served while its age ≤ the request's `max_age_s` (default 24 h).
- Hit → the ticket is born `done`, with `cached: true` and `age_s`.
- Only accepted results are cached. Failures never. Age is measured on the hub's clock (`results.stored_at`), not the worker's.
- In-flight dedup: an identical job already queued or running → the new ticket joins it, and one execution
  completes them all. A priority ticket joining a queued bulk one moves that execution to the priority lane.
- Joined tickets: a ticket row has `joined_to` (the execution's leader row); it mirrors the leader's status and gets its result.
  Cancelling or timing out the leader's own ticket hands the execution to the oldest joined ticket (it queues by its own id,
  so it loses its place in line); the last ticket out removes the queued execution. Deadlines are per ticket.
- `max_age_s: 0` skips the cache read; the fresh result is still stored, and a failed refresh never evicts the old one.
- ⚠️ **Scheduled monitors:** a daily cron that submits a whole list at once finds every entry from yesterday's run
  less than 24 h old (all of them were scraped after the cron time). The whole run is served from cache, every
  other day. Scheduled runs send `max_age_s` below their cadence (Ducky: 0).

## Dispatch — claim()

The worker sends `{ free, exits: [{ name, pool, country, public_ip }], health }`. (Slices 01–03: `{ free, labels, version, hold_ms? }`, labels as declared by the worker; the response also carries `lease_ms` so the worker renews at a third of it, at most every 15 s.) The hub fills up to `free`
slots, each with `{ attempt_id, job, exit }`: the hub picks the exit.

1. Lanes in order: exam → priority → bulk.
2. Inside a lane, iterate **sites, not jobs**: in-memory FIFO queues per (lane, site), ordered by their oldest
   job (built: one queue per (lane, site, required labels), so a site's jobs a worker can't take never hide the ones it can; a job's labels are
   its engine, `headful` for a browser job that is not headless, plus `requires` (slice 07 adds `proxy:<pool>`); claim takes the queue whose head id is oldest, one look per queue). One eligibility check per site, so 50k queued jobs for one site in its pacing gap cost nothing (a job
   scan would be O(queue) on every claim).
3. A site is eligible for this worker when the job's labels ⊆ the worker's labels and one of the worker's exits
   in the job's pool is: not benched on the site, not in this job's `tried_by` (for `blocked` retries), past its
   pacing gap on the site, and under `max_parallel` there.
4. Take the oldest job of the first eligible site; skip jobs whose identity is already running.
5. Mark it running, `lease_until = now + 60 s`, and set that exit's next allowed start on the site to now + random(`gap_ms`).
6. Nothing eligible → hold the request until a job arrives, a gap opens, or 25 s pass.

Built (slice 05): the claim carries `exits` (optional: none = one `direct` exit with no known IP) next to `labels`; the response is
`{ lease_ms, jobs: [{ attempt_id, job, exit }] }`, `exit` = the worker's own `{ name, pool, country, public_ip }` the hub chose. An exit's identity
is its `public_ip`; one that has none yet is private to its worker (`worker<id>:<name>`), so it never shares a ledger row. The eligibility check
(step 3) runs once per (lane, site, labels) queue: a gated site costs one look however many jobs wait; only a retry barred from this worker's
IPs makes it look at up to 16 jobs. The held claim wakes on its own timer when the earliest gap or bench it waits on ends, and when a job is
queued, finishes, or a host rule changes (not on a clock for `max_parallel`: a finishing job frees that). Held claims stay open across gap
openings: one claim per opening, plus the polls of a worker that is busy.

**Leases.** The worker renews every 15 s while working. An expired lease puts the job back in the queue, so a dead
worker's jobs come back within a minute and a slow page is never handed out twice. Each attempt has an
`attempt_id`: a result POST with an old or repeated id changes nothing, so retrying the POST after a 502 is
safe. Result bodies are gzip-encoded.

## Pacing and the ledger

- **Site** = registrable domain (port the alpha's `domainOf` with its `gov.lv` rule and its tests).
- **What gets burned is the exit IP, not the worker.** Ledger and pacing key on (exit public IP, site). Home
  machines behind one IP share one row; a worker with 10 Mullvad exits has 10.
- Ledger: 3 `blocked` in a row on (IP, site) → benched there for 1 h. Other sites are unaffected.
- Pacing: after a start on (IP, site), the next start waits random(`gap_ms`). `max_parallel` per (IP, site) defaults to 1.
- Host rules (`PUT /v1/hosts/:site`): a gap floor and `max_parallel`. Absent = defaults. Ducky's touchy DE sites
  (pkwteile drops pages without a 4–7 s gap) go here or in their jobs' `pacing`.
- The hub can't see public IPs (over the tailnet it only sees 100.x addresses), so workers report them: at start
  and every 30 min, per exit, through that exit, from an external IP echo.

Built (slice 05):
- Worker: `EXIT_IP_URL` (default `https://1.1.1.1/cdn-cgi/trace`; the body is an `ip=` line or a bare IP), `EXIT_CHECK_MS` (1800000),
  `EXIT_IP_TIMEOUT_MS` (3000). The first check runs before the worker says "ready", so the first claim carries the IP; a failed check keeps
  the last known IP (none = the exit stays private to its worker). One IP echo per exit, through that exit (slice 07).
- Hub knobs: `BENCH_MS` (3600000), `ONLINE_MS` (120000: a worker counts as online while its last request is that recent), `MAX_PARALLEL`
  (1: the `max_parallel` of a site with no host rule; tests of earlier slices that run many jobs of one fixture site raise it).
- Ledger: `ok` resets the streak; `blocked` adds one; the 3rd bench the IP on that site and the streak restarts at 0 (after the bench it takes 3 more).
  Other outcomes leave it alone. Persisted (table `ledger`), as are host rules (`hosts`). Pacing gaps and in-flight counts are memory;
  in-flight is rebuilt from running attempts at boot, a restart forgets open gaps.
- Pacing: the gap that follows a start is the starting job's own `pacing.gap_ms`, at least the host rule's `gap_floor_ms`.
- Host rules: `GET / PUT / DELETE /v1/hosts/:site` (client key; `:site` is normalized like a job's site). `PUT { gap_floor_ms: 0, max_parallel: 1, note: null }`
  replaces the whole rule (omitted = default); all three answer `{ site, gap_floor_ms, max_parallel, note, custom }`, `custom: false` = the defaults apply.
- `GET /v1/fleet` → `{ workers: [{ name, labels, version, last_seen, online, in_flight, exits: [{ name, pool, country, public_ip, benched: [{ site, until }] }] }], queues: { exam, priority, bulk } }`.
- Retries: a result whose outcome is in `retry.on` (never `http_4xx`, `script_error`, `refused`, even when listed) goes back to its queue by its
  id (ahead of newer jobs) while attempts used ≤ `retry.count`. `worker_error` and `lost` attempts don't count. A `blocked` result puts its IP in the job's
  `tried_by` (kept in memory, rebuilt from the attempts at boot; never in a column); the retry must run on another IP, and so must every later
  attempt of that job. A retry with no online exit left that is untried and not benched ends the job `failed` with the last outcome at once.
- `no_capable_worker` at submit: a new execution for a site benched on every online exit (workers seen within `ONLINE_MS` whose labels cover the job) is
  born `failed`; the 202 ticket (and a batch ticket) carries `error: { class, message }`. A cached answer or a join needs no exit. Jobs already queued
  when a site gets benched wait (they run when the bench ends, or fail at their deadline).
- An attempt row keeps `exit_name` and `exit_ip`; a job's `attempts` show `exit` and `exit_ip`, its result `exit`.
- shortcut: the ledger table is never pruned (one row per IP × site); add pruning by `last_at` if it grows.

## Workers: exits, browsers, sessions

- Config: `HUB_URL`, `WORKER_NAME`, `WORKER_KEY` or `ENROLL_TOKEN`, `SLOTS`, `MAX_BROWSERS`, and an exits file in
  serp-api's format (`direct`, `mullvad:se socks5://…`; `../serp-api/scripts/mullvad-pool.js` writes it).
- Proxy and headless are fixed when a browser launches → browsers keyed by (exit, headless): launched lazily,
  closed after 5 min idle, least-recently-used closed past `MAX_BROWSERS`, recycled on a CDP timeout or memory growth.
- Inside a browser: one context per (user agent, cookie set). Cookies a job earns (Cloudflare clearance is bound
  to IP + UA) carry over to the next job with the same UA on that exit; jobs with different cookie sets don't see
  each other's. When a browser closes, its contexts' cookies stay in worker memory and are restored on relaunch.
- Every job gets a fresh tab. The browser's first tab is never used (alpha: closing a wedged first tab killed the whole browser).
- One job, in order: SSRF re-check → tab setup (viewport, UA, headers + Accept-Language, timezone, geolocation,
  navigator.language, blocking, cookies) → navigate → challenge handling (body decides; wait up to 30 s while
  puppeteer-real-browser solves it; only 5 s on that exit + site after one went unsolved) → one retry on
  "execution context destroyed" (client-side redirects) → wait.selector (polled) → script with its timeout →
  extras → classify → release the tab with a 3 s bound → POST the result.
- Built in slice 02 (browser engine, direct exit): decisions that sharpen the list above.
  - The worker runs one Xvfb of its own (`-displayfd`, a free display; not one per launch, not the desktop's `DISPLAY`) and strips
    `WAYLAND_DISPLAY` and passes `--ozone-platform=x11` to headful Chromium: Fedora's chromium wrapper goes native Wayland as soon as
    `WAYLAND_DISPLAY` is set, which would put the window on the desktop. Chromium and Xvfb are killed by PID / profile dir when a
    browser closes and when the worker gets SIGTERM; a launch in flight is awaited first.
  - Classification comes right after the challenge step: a page that is `blocked` / `http_4xx` / `http_5xx` skips `wait.selector` and
    `script` (a selector that never appears on a block page would otherwise mask the block as a `timeout`). Extras are still returned.
  - `device: "mobile"` = a 390×844 touch viewport with `isMobile: false` (`isMobile: true` lays pages without `<meta viewport>` out at 980 px).
  - The script runs through CDP `Runtime.evaluate` (no `eval`, so a page's CSP cannot stop it); a function, a DOM node, `undefined` or
    a circular value → `script_error`. `console` uses its own CDP session with `Runtime.enable`, only for jobs that ask for it
    (rebrowser never enables the runtime domain: it is a bot signal).
  - Cookies a job brings are deleted from the shared jar after the job; cookies the site sets stay (per-UA contexts: slice 07).
  - `worker_error` is re-queued by the hub without a new attempt budget, up to 3 times per job; the 4th ends `failed`.
  - Worker knobs: `CHROME_PATH`, `BROWSER_IDLE_MS` (300000), `CHALLENGE_BUDGET_MS` (30000), `PROTOCOL_TIMEOUT_MS` (30000), `LAUNCH_TIMEOUT_MS` (30000: a launch that misses it, or whose Chromium exits right after spawn, is a `worker_error` at once, not after chrome-launcher's ~25 s DevTools polling).
- `http` engine: native fetch through the exit (serp-api's SOCKS5 undici dispatcher), same headers, cookies, UA and classification.
  A target's 407 is `blocked`: node's fetch throws on it, so the engine recognises that error's shape (see its `shortcut:` note). Redirects are followed by hand (max 10) with the SSRF re-check on every hop, so a redirect into private space ends `refused`; a cross-origin hop drops `cookie` and `authorization`.

Built (slice 07, proxy exits):
- **Exits file** (`EXITS_FILE`, one exit per line; unset = `direct` only): `direct`, `socks5://host:port`, `http://user:pass@host:port` (also `https://`, `socks5h://`), each with an optional
  `pool[:country]` before it (`mullvad:se socks5://10.64.0.1:1080`); `#` comments; an engines list after the exit (serp-api's `direct ddg,brave`) is accepted and ignored. Without a tag a
  `*.mullvad.net` relay is pool `mullvad` (country = the name's first two letters), anything else pool `proxy`; `direct` takes no tag. An exit's name is serp-api's id (the relay name without
  its Mullvad suffixes, else `host:port`) and must be unique. Every bad line is named with its number and the worker exits at once. `../serp-api/scripts/mullvad-pool.js` output loads as is.
  A file with no `direct` line still gets one: the exam runs on it and the hub's exit choice treats it like any other exit (shortcut: to keep the box's own IP out of `any`, tag jobs with a pool).
  A `socks5://` line with a login is refused: Chromium cannot authenticate SOCKS5, so an exit that needs auth is an `http://` one (`page.authenticate`).
- **`http` engine** through an exit: undici's `fetch` with serp-api's hand-rolled SOCKS5 `Agent` (hostname sent to the exit: socks5h) or `ProxyAgent` (HTTP proxies, auth from the URL). Direct jobs keep node's `fetch`.
- **Browsers** are keyed by (exit, headless): `--proxy-server`, `--proxy-bypass-list=<-loopback>` (Chromium never proxies loopback otherwise), `page.authenticate` for HTTP proxy auth. `MAX_BROWSERS` (4):
  a new browser past it closes the least recently used one first (an idle one before a busy one; a busy one's job is a free `worker_error` re-run). Idle close per browser (`BROWSER_IDLE_MS`).
- **Contexts**: one browser context per (user agent, cookie set), where a cookie set = the job's whole `request.cookies` (names, values, domains); at most 20 per browser (an idle one closes past that). After every job the
  context's cookies are copied into a worker-memory jar keyed (exit, exit IP, UA, cookie set) (at most 1000 jars, oldest dropped); a new context starts from its jar, so a browser that idled out,
  was evicted or crashed loses nothing, and a Cloudflare clearance earned on an exit is carried to the next job with the same UA there. Cookies a job brings stay in their own context (they are no longer
  deleted after the job: no other set can see them). puppeteer-real-browser's patches hold in these contexts (`--disable-blink-features=AutomationControlled` is browser-wide, the turnstile solver hooks every
  new target): the fallback "a browser per (exit, headless, UA)" was not needed.
- **Browser SSRF**: every document request (main frame and sub-frames, each redirect hop and client-side redirect) goes through `validateUrl` in request interception; a refused main-frame navigation ends the job `refused`.
- **Dead exits**: the worker checks every exit's public IP through that exit at start and every `EXIT_CHECK_MS`; a proxy exit whose echo fails is `up: false` in the next claim (sent at once: a change drops the held claim)
  and the hub stops choosing it until a check finds it up (fleet: `down: true` on the exit, only when down). A job that ends `network` through a proxy exit is probed the same way: if the exit is dead the job ends
  `worker_error: exit_dead: <exit>` (the hub re-queues it for free, `attempts[].error` shows it) instead of being counted against the site. A direct exit that fails its check keeps its last IP (the echo itself may be down).
- **Pool selection** (hub): the job's `proxy` becomes labels: `proxy:<pool>` (a pool, with or without country) the worker must hold, and `via:<proxy>` (any exit-restriction; not a worker label) that the queue key carries,
  so `open(site, via)` only offers exits that are up and in the pool (`direct` = pool `direct`; country matched case-insensitively). Among the open exits the least recently used one gets the job (`any` and a pool rotate).
  `proxy:<pool>` is earned, not declared: it is derived from the exits a worker reports, one per pool that has a live exit (the IP echo answered through it), shown in the fleet's labels. A job whose pool
  has no live exit anywhere fails `no_capable_worker` at submit; one already queued waits for the pool to come back or its deadline (shortcut).
- Test knobs: `EXITS_FILE`, `MAX_BROWSERS`, `EXIT_CHECK_MS`; Chromium is launched with `SHUB_PROFILE=<profile>` in its environment: crashpad handlers daemonize and name only `~/.config/chromium` on their command line, so `killProfile` finds them by that variable (`--crash-dumps-dir`, `--disable-breakpad` change nothing).

## Exam, labels, enrollment

- Labels v1: `http`, `browser`, `headful`, `proxy:<pool>`. Later: `cf_challenge`, `turnstile` (they need a public Cloudflare zone).
- The hub derives what a job needs: `engine: http` → `http`; `engine: browser` → `browser`; `headless: false` →
  `headful`; `proxy: <pool>` → `proxy:<pool>`; plus anything in `requires`.
- The exam = ordinary jobs pinned to one worker and exit, against fixture pages the hub serves (port from the
  alpha's `exam.js`): static, JS-rendered, delayed content, a redirect chain with a JS redirect, an accepted 404,
  a fake challenge that clears after 4 s, and a header echo (UA, headers, cookies, locale). The answers are known,
  so grading is a comparison. Proxy labels use a public page + IP echo through the exit (a proxy exit can't reach
  the hub's tailnet address).
- When: on first claim (until then the worker only gets exam jobs), every 24 h, on a new worker version, after
  `worker_error: browser_launch`, and after a run of `network` failures. A re-exam keeps the old labels until it
  is graded, except after a launch failure: then `browser` and `headful` go at once.
- A job no online worker can run fails at once with `no_capable_worker` instead of waiting out its deadline.
- Enrollment: `ENROLL_TOKEN` in the worker's `.env` → `POST /v1/worker/enroll { name }` → the worker gets its own
  key, keeps it in its data volume, and takes the exam. Re-enrolling a name replaces its key (rebuilt box). A hub
  CLI mints client keys, and worker keys by hand. Dropped alpha rules: one worker per IP (IP-keyed pacing handles
  shared IPs), 72 h revocation, generated names.

Built (slice 06):
- **Labels** are `http`, `browser`, `headful` (`proxy:<pool>` is derived from live proxy exits, slice 07); the `labels` a worker sends in its claim are ignored (kept in the
  message, unused). A job needs its engine, `headful` when `engine: browser` and `browser.headless` is false (the default), and its `requires`.
- **The exam** (`exam.service.ts`, pages at `GET /exam/:token/:test`, no key, only while that exam runs): 8 ordinary jobs in lane `exam`, `max_age_s: 0`,
  `retry.count: 0`, pinned to one worker by the label `worker:<id>` and to its `direct` exit, outside pacing and the ledger (site `exam:<token>:<test>`),
  no identity (so never cached). `static` (http) → `http`; `b-js`, `b-delayed`, `b-redirect` (302, 302, a JS redirect, the page), `b-status` (a 404 in
  `accept_status`) with `headless: true` → `browser`; `h-js`, `h-challenge` (a bot-check page that clears 4 s after its first hit), `h-echo` (UA, header,
  cookie, locale echoed back) with `headless: false` → `headful`. A label needs every test that names it; failing `static` leaves no labels. Every
  exam has fresh nonces; a graded or replaced exam's pages answer 404. Pages live on the hub: exam URLs use the address the worker reached the hub at
  (the claim's `Host`). The claim gives an exam's jobs out all at once, beyond `free`, and the job carries `exam_origin`: the worker lets that host through its
  SSRF guard for that one job (a normal job to the hub is `refused`). Beyond `free` so the tests run side by side: the 4 s challenge is the exam's floor, not 8 tests in a row.
- **When**: first claim (an ungraded worker gets exam jobs only; its labels are empty; a job submitted meanwhile counts it as capable and waits), every
  `EXAM_EVERY_MS` (24 h), a new worker version (the worker's `WORKER_VERSION`, default the package version), `worker_error` whose message starts with
  `browser_launch` (the worker prefixes it), and 5 `network` outcomes in a row over at least 3 sites (counted per worker, any other outcome resets it). A re-exam keeps
  the old labels until graded, except after a launch failure: `browser` and `headful` go at once. A worker that has lost labels (launch failure, failed
  `static`) sits the exam again every `EXAM_RETRY_MS` (3 s) until it earns them back. A running exam older than 2 minutes is replaced.
- Fleet: workers carry `exam_at` (when the last exam was graded; null = never) and `examining`.
- `no_capable_worker` at submit: workers are online and none holds the job's labels (an ungraded one counts as capable) → born `failed`, the ticket
  carries `error`. With no worker online at all (a fresh hub, workers between polls) the job waits: a restart must not fail the queue.
- Enrollment: `POST /v1/worker/enroll { name }` with `Authorization: Bearer <ENROLL_TOKEN>` → `{ name, key }` (shown once, only the hash is stored); no
  `ENROLL_TOKEN` on the hub → 404, a wrong token → 401, checked before the body. Re-enrolling a name replaces its key and resets its labels and exam. A worker
  with `ENROLL_TOKEN` and no `WORKER_KEY` reads `DATA_DIR/worker-key` or enrolls and writes it (mode 0600). shortcut: a saved key the hub no longer accepts is not replaced.
- Hub knobs: `EXAM_EVERY_MS`, `EXAM_RETRY_MS`, `EXAM_DELAY_MS` (the delayed page, 1500), `EXAM_CHALLENGE_MS` (4000), `ENROLL_TOKEN`, and `EXAM_OFF=1` (tests of
  earlier slices only: no exams, labels as the worker declares them; the test helpers set it, slice 06's own tests clear it).

## BigQuery logger

Reuses Ducky's `src/runs/bigquery.ts` (REST, no SDK; service-account key or gcloud ADC; `BQ_API` points tests at a
fake) and its outbox: rows land in SQLite first, a flush every 60 s sends unsent rows with `insertId` = row id,
and when BigQuery is down the rows wait.

Dataset `a-v-dev.scraperhub` (EU), tables partitioned by day on `ts`:

- `attempts` (clustered by site, worker): one row per page load. Job, n, client, lane, site, url, worker, exit,
  exit IP, engine, headless, outcome, HTTP status, error, queue / nav / challenge / script / total ms, bytes,
  worker git sha, tags.
- `jobs` (clustered by client, site): one row per finished ticket. Batch, client, lane, site, outcome, cached,
  attempts, worker errors, ms from submit to finish, tags.
- `fleet` (clustered by worker): every minute, one row per online worker (slots, busy, browsers, RSS, Chromium
  processes, version) and one hub row (queued per lane, age of the oldest queued job, workers online).

`BQ_PROJECT`, `BQ_DATASET`, `BQ_LOCATION` unset → local only.

## API

Client key (`Authorization: Bearer …`):

| Route | |
|---|---|
| `POST /v1/jobs[?wait=s]` | one job → `{ id, status }`; or `{ jobs: […] }` (1–1000, else 400) → 202 `{ batch_id, tickets: [{ index, id, status }], rejected: [{ index, error }] }`: valid items are accepted whatever the others do |
| `GET /v1/jobs/:id[?wait=s]` | status + result |
| `DELETE /v1/jobs/:id` | cancel if queued |
| `GET /v1/batches/:id` | `{ id, created_at, total, counts }`; `?results=1&status=done&after=<cursor>&limit=<1..500, default 100>` adds `jobs` (id, status, result, error, … without spec / attempts) in id order and `next` (the cursor for `after`, null at the end); a bad limit / status / cursor → 400 |
| `DELETE /v1/batches/:id` | cancel what is still queued → `{ id, cancelled, counts }`; running jobs finish normally |
| `GET` / `PUT` / `DELETE /v1/hosts/:site` | host rules (DELETE = back to the defaults) |
| `GET /v1/fleet` | workers, labels, exits, queue depth (JSON, not a dashboard) |
| `POST /mcp` | the same as MCP tools |
| `GET /docs` | Swagger |

Worker key: `POST /v1/worker/enroll` (token instead of a key), `/v1/worker/claim`, `/v1/worker/lease` (→ `{ renewed }`),
`/v1/worker/result` (→ `{ applied }`). Open: `GET /v1/health`. A client key on a worker route, or a worker key on a client route, is a 403
(client keys start `shk_`, worker keys `shw_`). Invalid jobs: 400 with `message: ["<field>: <reason>", …]`.

## Data model (SQLite via node:sqlite, WAL)

```
clients   id, name, key_hash, priority_cap, created_at
batches   id, client_id, created_at
workers   id, name, key_hash, slots, version, labels, exam, last_seen, disabled
exits     worker_id, name, pool, country, public_ip, checked_at
jobs      id (the ticket), client_id, batch_id, client_ref, spec, identity, site, lane, requires, status,
          deadline_at, attempt_id, lease_until, result_id,
          error_class, error, created_at, finished_at
attempts  id, job_id, n, worker_id, exit_name, exit_ip, started_at, finished_at, outcome, http_status, error,
          timings, bytes, worker_sha
results   id, identity, attempt_id, outcome, http_status, final_url, data, extras_path, scraped_at
ledger    exit_ip, site, ok, fail, streak, benched_until, last_at
hosts     site, gap_floor_ms, max_parallel, note
outbox    id, tbl, row, created_at, sent_at
```

Keys are stored as sha256 hashes. `RETENTION_HOURS` (default 72) deletes old jobs, attempts, results and extras
files (specs hold cookies and headers); BigQuery keeps the history. Rebuilt in memory at boot: per (lane, site)
queues, pacing state, in-flight counts, held claims; running jobs whose lease expired go back to queued.

## Security

- The hub binds 127.0.0.1; `BIND=<tailnet ip>` lets remote workers in. Tailnet traffic bypasses the host firewall
  on every node (`ts-input`), so keys are the gate.
- Caller scripts run unsandboxed in worker browsers. Fine because every caller is ours; revisit before anyone else gets a key.
- SSRF: scheme, credentials in the URL, private/reserved ranges incl. CGNAT, checked after DNS — by the hub at
  submit and by the worker before fetching. The exam fixtures are the only allowlisted private origin.

## Repo layout

```
src/contract/   zod: job, result, worker messages; identity(); site()
src/hub/        main.ts, app.ts, db.ts, jobs/, dispatch/ (claim, lanes, pacing, ledger),
                workers/ (enroll, exam, fixtures), cache/, hosts/, bq/, mcp/
src/worker/     main.ts, loop.ts, browsers.ts, browser-engine.ts, http-engine.ts, exits.ts   (the SSRF guard lives in src/contract/ssrf.ts, shared)
test/           unit, e2e (hub + real worker vs a local fixture site), chaos, soak
docker/         worker image + run.sh (ported from the alpha)
```

Nest 12 is ESM-only (`.js` suffix on local imports); `@nestjs/swagger` 12 needs TypeScript ≤ 6; zod 4 schemas feed
validation, Swagger and MCP (nice-ui gotchas).

## Build order (vertical slices: one slice → tests → docs → commit)

0. Scaffold from nice-ui: hub boots, SQLite, client-key CLI, `/v1/health`, contract package, test harness.
1. Tracer bullet: submit one job → worker (`http` engine) claims → result → `GET /v1/jobs/:id`. Leases, attempt ids, gzip results.
2. Browser engine: browser pool (direct exit), the full spec, challenge handling, the alpha's traps as tests.
3. Batches and lanes: per-site queues, priority caps, long-poll claim, `?wait`.
4. Cache and in-flight dedup.
5. Exit IPs, ledger, pacing, host rules, retry routing, `worker_error`.
6. Exam, labels, enrollment, `no_capable_worker`.
7. Exits: Mullvad pool, browsers per (exit, headless), contexts per (UA, cookie set), cookie carry-over.
8. BigQuery logger (fake-BigQuery e2e, as in Ducky).
9. MCP + Swagger pass.
10. Chaos suite + 24 h soak.
11. Ducky moves its previews and runs to the hub (in Ducky's repo).

## v1.00 exit criteria

- The `/v1` contract is frozen; a breaking change means `/v2`.
- Chaos suite: hub restart mid-run, worker SIGKILL mid-job, Chromium killed, 502 on a result POST, dead proxy exit,
  a site that crawls, malformed worker results → 0 jobs lost, 0 doubled, 0 stuck.
- 24 h soak on fedora with Ducky's DE list over Mullvad exits: flat memory, 0 orphan Chromium/Xvfb, success at
  least as good as the alpha's on the same list.
- Ducky's previews and scheduled runs go through the hub.

## Deferred

SERP (stays in serp-api) · webhooks · navigation `steps` (click → new page → extract) · `http` → `browser`
auto-escalation · screenshots · named sessions · a residential proxy provider (exits are pluggable) · Cloudflare
exam tests (need a public zone) · Pi / tunnel deploy · round-robin between projects in bulk · a reserved priority
slot · result cross-checks and trust scores.

## Traps to carry over (each becomes a test)

From the alpha:
- The slot pool collapsed to one slot on a trickle (slots retired on a briefly empty board). Test pools and
  keep-alives against a trickle, not a burst, and test that idle timers really expire.
- A tab whose navigation timed out never settles its CDP calls → bound every release (3 s). Never use or close the browser's first tab.
- `domcontentloaded` races client-side redirects → one retry on "execution context destroyed".
- Closing a browser mid-launch orphaned Chromium → await the launch first.
- A 403/503 without challenge markers → one short re-read before judging.
- `--no-sandbox` raises Chrome's infobar = a free bot signal. Never.
- `--disable-gpu` always (slice 05b): on a host with a flaky GPU driver (fedora, nouveau) Chromium's GPU process stalls the whole machine; the worker renders in software, headful on Xvfb included.
- Containers: docker's default seccomp kills Chromium's sandbox (`SECCOMP=unconfined` knob; podman is fine);
  `--shm-size` ≈ 256 MB per slot; SELinux `:Z` on mounts; `podman build --format docker` keeps HEALTHCHECK;
  no user knobs in Dockerfile `ENV` (they silently beat `.env`).
- Big result POSTs through Cloudflare came back 502 → idempotent retries.
- Routing tests passed on the wrong worker because ids were URL hashes → pin jobs in tests.

From serp-api:
- Chromium 157 sets `navigator.webdriver = true` unless `--disable-blink-features=AutomationControlled`.
- puppeteer-real-browser leaks one Xvfb per launch → one shared display.
- prb's async `targetcreated` handler throws an unhandled TargetCloseError → process exit → scoped guard.
- Kill Chromium by PID on close (orphans); self-heal a half-dead browser after a crash.
- `ElementHandle.click()` hangs on Wayland headful → in-page clicks, Xvfb by default.
- `waitForSelector` wedges on re-render → polled waits; a per-attempt deadline; recycle the browser on a CDP timeout.

From Ducky:
- After one unsolved challenge on a site, later ones get ≤ 5 s instead of the full budget.
- `cf_clearance` is bound to the UA (and IP) → cookies carried per (exit, UA).
- Some pages render an empty shell first (trodo `.price-block`): wait for an element that arrives with the content.

## Open — verify during build

- Do puppeteer-real-browser's patches hold in non-default browser contexts? Yes (slice 07, tested): `navigator.webdriver` is false and the fake challenge is solved.
- Browser churn with many exits: the hub may need to prefer exits the worker reports as warm.
- Chromium can't authenticate SOCKS5 proxies. Mullvad's need none; a paid provider may need an HTTP proxy with `page.authenticate`.
