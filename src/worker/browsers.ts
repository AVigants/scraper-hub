//========== IMPORTS ==========
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
// shortcut: types come from prb's own dependency (rebrowser-puppeteer-core), not a direct one; add it to package.json if prb stops pulling it in
import type { Browser, BrowserContext, Cookie, Page } from 'rebrowser-puppeteer-core';
import type { Route } from './exits.js';

//========== VARIABLES ==========
export type { Page };
const CHROME_PATH = process.env.CHROME_PATH || '/usr/bin/chromium-browser';
const BROWSER_IDLE_MS = Number(process.env.BROWSER_IDLE_MS) || 300_000;
const MAX_BROWSERS = Number(process.env.MAX_BROWSERS) || 4; // past this the least recently used browser closes
const MAX_SESSIONS = 20; // contexts per browser; past this an idle one closes (its cookies are in JARS)
const MAX_JARS = 1000;
// a hung CDP call (renderer stuck mid-job) otherwise blocks for puppeteer's 180 s default
const PROTOCOL_TIMEOUT_MS = Number(process.env.PROTOCOL_TIMEOUT_MS) || 30_000;
// a launch takes seconds: past this it fails (worker_error) and its Chromium is killed
const LAUNCH_TIMEOUT_MS = Number(process.env.LAUNCH_TIMEOUT_MS) || 30_000;
const LAUNCH_POLL_MS = 100;
const CLOSE_BOUND_MS = 5000;
const RELEASE_BOUND_MS = 3000;
const KILL_TRIES = 200; // × 50 ms

// chrome-launcher's default flags minus --disable-component-update (prb removes it too: component updates are part of
// looking like a real browser). prb's own list hardcodes --no-sandbox (a yellow infobar = a free bot signal), so we
// launch with ignoreAllFlags and supply everything ourselves, AutomationControlled included.
const DISABLED_FEATURES = ['Translate', 'OptimizationHints', 'MediaRouter', 'DialMediaRouteProvider', 'CalculateNativeWinOcclusion', 'InterestFeedContentSuggestions', 'CertificateTransparencyComponentUpdater', 'AutofillServerCommunication', 'PrivacySandboxSettings4', 'RenderDocument', 'AutomationControlled'];
const CHROME_FLAGS = [
  `--disable-features=${DISABLED_FEATURES.join(',')}`,
  // Chromium 157 sets navigator.webdriver = true without this one; the feature flag above no longer hides it
  '--disable-blink-features=AutomationControlled',
  '--disable-extensions', '--disable-component-extensions-with-background-pages', '--disable-background-networking',
  '--disable-client-side-phishing-detection', '--disable-sync', '--metrics-recording-only', '--disable-default-apps',
  '--mute-audio', '--no-default-browser-check', '--no-first-run', '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--disable-ipc-flooding-protection',
  '--password-store=basic', '--use-mock-keychain', '--force-fieldtrials=*BackgroundTracing/default/', '--disable-hang-monitor',
  '--disable-prompt-on-repost', '--disable-domain-reliability', '--propagate-iph-for-testing',
  // Fedora's chromium wrapper adds --enable-gpu-rasterization --ignore-gpu-blocklist: the GPU process then opens /dev/dri and stalls the host's nouveau driver (tens of seconds). Software rendering on Xvfb.
  '--disable-gpu',
  // a desktop-sized window; mobile jobs emulate their viewport per tab
  '--window-size=1366,1000',
];

type Launched = { browser: Browser; profile: string };
type Session = { context: Promise<BrowserContext>; open: number }; // one browser context per (user agent, cookie set)
type Entry = { key: string; route: Route; launching: Promise<Launched>; launched?: Launched; open: number; used: number; timer?: NodeJS.Timeout; sessions: Map<string, Session> };
export type Tab = { page: Page; entry: Entry; session: Session; jar: string };
export type Who = { userAgent: string | null; cookies: object[] }; // what a job's cookies and UA say about which context it belongs in

// shortcut: a worker that is SIGKILLed (not SIGTERMed) leaves its Chromium and Xvfb behind; a process supervisor or container removes them
const POOL = new Map<string, Entry>(); // `${exit}|${headless}` → browser
let USE_SEQ = 0;
// Cookies per (exit, exit IP, UA, cookie set), kept in worker memory after every job: a browser that closes (idle, least recently used, crashed) loses nothing, and the next one restores them.
// Cloudflare's clearance is bound to IP + UA, hence the key. shortcut: gone when the worker restarts; at most MAX_JARS sets, the oldest dropped first.
const JARS = new Map<string, Cookie[]>();
let closing = false;
let XVFB: ChildProcess | null = null;
let XVFB_DISPLAY: Promise<string> | null = null;

// ☠️ prb's `browser.on('targetcreated', async …)` has no catch: a tab that closes while it is being set up
// ("Target closed", "Requesting main frame too early!") is an unhandled rejection that would kill the worker.
// Swallow only rejections raised inside prb; anything else still crashes.
process.on('unhandledRejection', (err) => {
  if (/puppeteer-real-browser/.test(inspect(err))) return console.log(`[prb] ignored stray tab error: ${(err as Error).message?.slice(0, 100)}`);
  throw err;
});

// ☠️ chrome-launcher spawns Chromium without an 'error' listener: a binary that cannot be spawned (a directory, a script with a
// bad shebang, ENOENT, EACCES) becomes an uncaught exception that would kill the worker and strand its job. While a launch is
// in flight such a spawn error rejects that launch; every other uncaught error still kills the worker.
// shortcut: a spawn error rejects every launch in flight, not only the one that spawned (all use the same CHROME_PATH, so they fail alike); key it by PID if exits ever get their own binaries.
const SPAWN_WAITERS = new Set<(e: Error) => void>();
process.on('uncaughtException', (err) => {
  if (SPAWN_WAITERS.size && /^spawn\b/.test((err as NodeJS.ErrnoException).syscall ?? '')) return SPAWN_WAITERS.forEach((reject) => reject(err));
  console.error(err);
  process.exit(1);
});

//========== HELPER FUNCTIONS ==========
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bounded = (p: Promise<unknown>, ms: number) => Promise.race([p.catch(() => {}), sleep(ms)]);

// One shared Xvfb per worker process, on a display Xvfb picks itself (-displayfd): prb starts one per launch and
// only stops it on a clean disconnect, so crashes leaked them. Never the desktop's DISPLAY.
function xvfbDisplay(): Promise<string> {
  XVFB_DISPLAY ??= new Promise((resolve, reject) => {
    const child = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1920x1080x24', '-ac', '-nolisten', 'tcp'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
    XVFB = child;
    child.stdio[3]!.once('data', (d) => resolve(':' + String(d).trim()));
    child.once('error', reject);
    child.once('exit', () => {
      XVFB = XVFB_DISPLAY = null; // died: the next headful launch starts a new one
      reject(new Error('Xvfb exited'));
    });
  });
  return XVFB_DISPLAY;
}

// A fresh Chromium profile is a first run, and Fedora's build answers it with a modal "Additional Terms of Service"
// dialog that blocks the launch. The sentinel + eula_accepted make IsChromeFirstRun() false before Chromium starts.
function seedProfile() {
  const dir = mkdtempSync(join(tmpdir(), 'shub-profile-'));
  writeFileSync(join(dir, 'First Run'), '');
  writeFileSync(join(dir, 'Local State'), JSON.stringify({ eula_accepted: true }));
  mkdirSync(join(dir, 'Default'), { recursive: true });
  writeFileSync(join(dir, 'Default', 'Preferences'), JSON.stringify({ profile: { exit_type: 'Normal', exited_cleanly: true } }));
  return dir;
}

const readFileSyncOr = (path: string) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
};

// Not gone and not a zombie (a child of ours that exited stays a zombie until node reaps it).
function processAlive(pid: number) {
  const stat = readFileSyncOr(`/proc/${pid}/stat`);
  return !!stat && stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
}

// Every live (non-zombie) process of a browser: the ones with its profile dir anywhere in their command line (crashpad handlers: SHUB_PROFILE in their environment), plus all their descendants (GPU, utility and
// renderer helpers, which do not all carry it). Chromium's children may be spawned while we look, so callers loop until it is empty.
function profilePids(profile: string): number[] {
  const parent = new Map<number, number>();
  const roots: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const [state, ppid] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (state === 'Z') continue; // dead, waiting for its parent to reap it
      parent.set(Number(name), Number(ppid));
      const cmdline = readFileSync(`/proc/${name}/cmdline`, 'utf8');
      if (cmdline.includes(profile) || (cmdline.includes('crashpad_handler') && readFileSync(`/proc/${name}/environ`, 'utf8').includes(`SHUB_PROFILE=${profile}\0`))) roots.push(Number(name));
    } catch {} // gone already
  }
  const found = new Set(roots);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, ppid] of parent) if (found.has(ppid) && !found.has(pid)) (found.add(pid), (grew = true));
  }
  return [...found];
}

// SIGKILL the whole tree and wait until it is gone (a bounded wait: SIGKILL cannot be refused, but reaping takes a moment under load).
async function killProfile(profile: string) {
  for (let i = 0; i < KILL_TRIES; i++) {
    const pids = profilePids(profile);
    if (!pids.length) break;
    for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch {}
    await sleep(50);
  }
  rmSync(profile, { recursive: true, force: true });
}

async function launch(entry: Entry, headless: boolean): Promise<Launched> {
  // A clearer message for the common case (the path is not there / not executable); the uncaughtException guard above is the real fix.
  try {
    accessSync(CHROME_PATH, constants.X_OK);
  } catch (e) {
    throw new Error(`cannot launch the browser: ${(e as Error).message} (CHROME_PATH=${CHROME_PATH})`);
  }
  const display = headless ? null : await xvfbDisplay();
  const profile = seedProfile();
  let onSpawnError!: (e: Error) => void;
  let watch: NodeJS.Timeout | undefined;
  let deadline: NodeJS.Timeout | undefined;
  try {
    const { connect } = createRequire(import.meta.url)('puppeteer-real-browser') as { connect: (o: object) => Promise<{ browser: Browser }> };
    const spawnFailed = new Promise<never>((_, reject) => SPAWN_WAITERS.add((onSpawnError = (e) => reject(new Error(`cannot launch the browser: ${e.message} (CHROME_PATH=${CHROME_PATH})`)))));
    // chrome-launcher writes <profile>/chrome.pid right after spawn and then polls DevTools for ~25 s: a Chromium that exits
    // meanwhile (/bin/false, a crash on start) must fail the launch at once, and a hung one at the deadline.
    const failed = new Promise<never>((_, reject) => {
      watch = setInterval(() => {
        const pid = Number(readFileSyncOr(join(profile, 'chrome.pid')));
        if (pid && !processAlive(pid)) reject(new Error(`cannot launch the browser: it exited right after it started (CHROME_PATH=${CHROME_PATH})`));
      }, LAUNCH_POLL_MS);
      deadline = setTimeout(() => reject(new Error(`cannot launch the browser: no DevTools endpoint after ${LAUNCH_TIMEOUT_MS} ms (CHROME_PATH=${CHROME_PATH})`)), LAUNCH_TIMEOUT_MS);
    });
    const connecting = connect({
      ignoreAllFlags: true,
      disableXvfb: true,
      turnstile: true,
      // Crashpad handlers daemonize (re-parented to init) and take `--database=~/.config/chromium/Crash Reports`: nothing in their command line names the profile (--crash-dumps-dir and --disable-breakpad change nothing), so they carry SHUB_PROFILE in their environment, which profilePids reads.
      // A proxy: Chromium never proxies loopback unless told to (the tests' fixture sites, and any proxy test, are on 127.0.0.x). Chromium can't authenticate SOCKS5: HTTP proxies get page.authenticate.
      args: [...CHROME_FLAGS, ...(entry.route.chromeArg ? [entry.route.chromeArg, '--proxy-bypass-list=<-loopback>'] : []), ...(headless ? ['--headless=new'] : ['--ozone-platform=x11'])],
      customConfig: {
        chromePath: CHROME_PATH,
        userDataDir: profile,
        handleSIGINT: false,
        envVars: { ...process.env, SHUB_PROFILE: profile, ...(display && { DISPLAY: display, WAYLAND_DISPLAY: undefined, XDG_SESSION_TYPE: 'x11' }) }, // Fedora's wrapper goes native Wayland when WAYLAND_DISPLAY is set: that would open on the desktop
      },
      connectOption: { defaultViewport: null, protocolTimeout: PROTOCOL_TIMEOUT_MS },
    });
    connecting.catch(() => {}); // when the race is lost, prb's own late rejection is not news
    const { browser } = await Promise.race([spawnFailed, failed, connecting]);
    browser.on('disconnected', () => {
      if (POOL.get(entry.key) === entry) POOL.delete(entry.key);
      clearTimeout(entry.timer);
      void killProfile(profile);
    });
    return { browser, profile };
  } catch (e) {
    await killProfile(profile); // a launch that died half-way may have left Chromium running
    throw e;
  } finally {
    SPAWN_WAITERS.delete(onSpawnError);
    clearInterval(watch);
    clearTimeout(deadline);
  }
}

// Graceful close, then SIGKILL whatever is left (Chromium kept running after close() returned, and the caller's exit orphaned it).
async function shut(entry: Entry) {
  if (POOL.get(entry.key) === entry) POOL.delete(entry.key);
  clearTimeout(entry.timer);
  const launched = await entry.launching.catch(() => null); // never close mid-launch: that orphaned Chromium
  if (!launched) return;
  await bounded(launched.browser.close(), CLOSE_BOUND_MS);
  await killProfile(launched.profile);
}

function armIdle(entry: Entry) {
  clearTimeout(entry.timer);
  if (entry.open > 0) return;
  entry.timer = setTimeout(() => entry.open === 0 && void shut(entry), BROWSER_IDLE_MS);
}

//========== MAIN ==========
const sessionKey = (w: Who) => `${w.userAgent ?? ''}\0${createHash('sha1').update(JSON.stringify(w.cookies.map((c) => JSON.stringify(c)).sort())).digest('hex')}`;

// Past MAX_BROWSERS the least recently used browser closes (an idle one before a busy one: a busy one's job is re-run by the hub for free).
async function makeRoom() {
  while (POOL.size >= MAX_BROWSERS) {
    const all = [...POOL.values()];
    const pool = all.some((e) => e.open === 0) ? all.filter((e) => e.open === 0) : all;
    await shut(pool.reduce((a, b) => (b.used < a.used ? b : a)));
  }
}

// The context for (UA, cookie set) in this browser; a new one starts from the jar kept for it, so a browser that closed in between loses nothing.
function sessionIn(entry: Entry, browser: Browser, key: string, jar: string): Session {
  let session = entry.sessions.get(key);
  if (session) entry.sessions.delete(key); // re-added below: the map is in least-recently-used order
  else {
    const idle = entry.sessions.size >= MAX_SESSIONS ? [...entry.sessions].find(([, s]) => s.open === 0) : undefined;
    if (idle) (entry.sessions.delete(idle[0]), void bounded(idle[1].context.then((c) => c.close()), CLOSE_BOUND_MS));
    session = {
      context: (async () => {
        const context = await browser.createBrowserContext();
        const cookies = JARS.get(jar);
        if (cookies?.length) await context.setCookie(...cookies);
        return context;
      })(),
      open: 0,
    };
  }
  entry.sessions.set(key, session);
  session.open++;
  return session;
}

async function openOnce(route: Route, headless: boolean, who: Who): Promise<Tab> {
  if (closing) throw new Error('worker is shutting down');
  const key = `${route.exit.name}|${headless}`;
  let entry = POOL.get(key);
  if (!entry) {
    await makeRoom();
    entry = POOL.get(key); // another job may have launched it while we made room
  }
  if (!entry) {
    const fresh: Entry = { key, route, open: 0, used: 0, sessions: new Map(), launching: null as unknown as Promise<Launched> };
    fresh.launching = launch(fresh, headless).then((l) => (fresh.launched = l));
    fresh.launching.catch(() => POOL.get(key) === fresh && POOL.delete(key));
    POOL.set(key, (entry = fresh));
  }
  entry.open++;
  entry.used = ++USE_SEQ;
  clearTimeout(entry.timer);
  const sk = sessionKey(who);
  const jar = `${route.exit.name}|${route.exit.public_ip}|${sk}`;
  let session: Session | undefined;
  try {
    const { browser } = await entry.launching;
    session = sessionIn(entry, browser, sk, jar);
    // a fresh tab per job; the browser's first tab is never touched (closing a wedged first tab killed the whole browser)
    const page = await (await session.context).newPage();
    if (route.auth) await page.authenticate(route.auth);
    return { page, entry, session, jar };
  } catch (e) {
    entry.open--;
    if (session) session.open--;
    throw e;
  }
}

// A cached browser can be half-dead (one Chromium process killed: CDP socket open, no 'disconnected', newPage fails):
// recycle it and relaunch once.
export async function openTab(route: Route, headless: boolean, who: Who): Promise<Tab> {
  try {
    return await openOnce(route, headless, who);
  } catch (e) {
    const entry = POOL.get(`${route.exit.name}|${headless}`);
    if (!entry || closing) throw e;
    await shut(entry);
    return openOnce(route, headless, who);
  }
}

// The job's cookies go to the jar first (the browser may close any time after), then the tab closes.
// A tab with a timed-out navigation never settles its CDP calls: bound the close, never wait for it.
// shortcut: a tab whose renderer is stuck (infinite loop) outlives the bound until its browser closes
export async function releaseTab({ page, entry, session, jar }: Tab) {
  const cookies = await Promise.race([session.context.then((c) => c.cookies()).catch(() => null), sleep(RELEASE_BOUND_MS).then(() => null)]);
  if (cookies) {
    JARS.delete(jar); // re-added last: the oldest jar is the first key
    JARS.set(jar, cookies);
    if (JARS.size > MAX_JARS) JARS.delete(JARS.keys().next().value!);
  }
  await bounded(page.close(), RELEASE_BOUND_MS);
  session.open = Math.max(0, session.open - 1);
  entry.open = Math.max(0, entry.open - 1);
  entry.used = ++USE_SEQ;
  armIdle(entry);
}

// A CDP call that timed out leaves the browser in an unknown state: drop it, the next job relaunches.
export const recycle = (tab: Tab) => shut(tab.entry);

export async function closeAll() {
  closing = true;
  await Promise.all([...POOL.values()].map(shut));
  if (XVFB_DISPLAY) await XVFB_DISPLAY.catch(() => {}); // stopped during Xvfb's start: wait, then stop it
  if (XVFB) {
    const x = XVFB;
    await new Promise<void>((r) => (x.once('exit', () => r()), x.kill('SIGTERM'), setTimeout(r, CLOSE_BOUND_MS).unref()));
    x.kill('SIGKILL');
  }
}
