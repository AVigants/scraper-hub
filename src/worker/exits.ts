//========== IMPORTS ==========
import { readFileSync } from 'node:fs';
import { connect, isIP, type Socket } from 'node:net';
import * as tls from 'node:tls';
import { Agent, type Dispatcher, fetch as undiciFetch, ProxyAgent } from 'undici';
import type { Exit } from '../contract/index.js';

//========== VARIABLES ==========
// How a job gets out through one exit: the engines read what they need (http: dispatcher, browser: chromeArg + auth).
export type Route = { exit: Exit; url: string | null; dispatcher?: Dispatcher; chromeArg?: string; auth?: { username: string; password: string } };

const DIRECT = (): Route => ({ exit: { name: 'direct', pool: 'direct', country: null, public_ip: null, up: true }, url: null });
const SOCKS_TIMEOUT_MS = 10_000;
// Only `direct` until loadExits(). The hub keys its ledger and pacing on public_ip, so it must be right.
export const ROUTES: Route[] = [DIRECT()];
// What the claim sends. The same objects as the routes': a check that finds another IP, or a dead exit, changes them in place.
export const EXITS: Exit[] = ROUTES.map((r) => r.exit);
// Fires 'change' when a check finds another IP or an exit going down / coming back: the claim loop drops its held claim and sends the new exits at once.
export const exitsChanged = new EventTarget();
let ECHO: { url: string; timeoutMs: number; log: (m: string) => void } | undefined;

//========== HELPER FUNCTIONS ==========
// SOCKS5 CONNECT, no auth, hostname sent as ATYP 0x03 (= socks5h: DNS resolves at the exit; local DNS would return AAAA and an IPv4-only relay then fails).
// Ported from serp-api's ProxyPool. undici's ProxyAgent is HTTP only. shortcut: assumes each reply arrives in one chunk (true for the short handshake frames).
function socks5(host: string, port: number, targetHost: string, targetPort: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, host);
    const fail = (e: Error) => (sock.destroy(), reject(e));
    sock.setTimeout(SOCKS_TIMEOUT_MS, () => fail(new Error(`socks timeout via ${host}`)));
    sock.on('error', fail);
    sock.once('connect', () => sock.write(Buffer.from([0x05, 0x01, 0x00])));
    sock.once('data', (greeting) => {
      if (greeting[1] !== 0x00) return fail(new Error('socks: no acceptable auth method'));
      const name = Buffer.from(targetHost);
      sock.once('data', (reply) => {
        if (reply[1] !== 0x00) return fail(new Error(`socks: connect rejected (code ${reply[1]})`));
        sock.setTimeout(0);
        sock.removeListener('error', fail);
        resolve(sock);
      });
      sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, name.length]), name, Buffer.from([targetPort >> 8, targetPort & 0xff])]));
    });
  });
}

// ☠️ Use undici's own fetch with this dispatcher (the engines do): a dispatcher from another undici than the fetch's gave `fetch failed` (rpi02w).
function socksDispatcher(host: string, port: number) {
  return new Agent({
    connect(opts, cb) {
      const target = Number(opts.port) || (opts.protocol === 'http:' ? 80 : 443);
      socks5(host, port, opts.hostname, target)
        .then((socket) => {
          if (opts.protocol === 'http:') return cb(null, socket);
          const secure = tls.connect({ socket, servername: opts.servername || opts.hostname, ALPNProtocols: ['http/1.1'] });
          secure.once('secureConnect', () => cb(null, secure));
          secure.once('error', (e) => cb(e, null));
        })
        .catch((e) => cb(e, null));
    },
  });
}

// One line of the exits file: `direct` | `socks5://host:port` | `http://user:pass@host:port`, with an optional `pool[:country]` before it.
// An engines list after it (serp-api's `direct ddg,brave`) is accepted and ignored. Throws a message naming the problem.
function parseLine(line: string): Route {
  let tokens = line.split(/\s+/);
  let tag: string | undefined;
  if (tokens[0] !== 'direct' && !tokens[0].includes('://')) {
    tag = tokens.shift();
    if (!/^[a-z0-9_-]+(:[a-zA-Z]{2})?$/.test(tag!)) throw new Error(`"${tag}" is not pool or pool:country`);
  }
  const [target, ...rest] = tokens;
  if (!target || rest.length > 1 || (rest[0] && !/^[a-z0-9_,-]+$/i.test(rest[0]))) throw new Error('expected [pool[:country]] direct | socks5://host:port | http://user:pass@host:port');
  if (target === 'direct') {
    if (tag) throw new Error('direct takes no pool: it is always pool "direct"');
    return DIRECT();
  }
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    throw new Error(`"${target}" is not a URL`);
  }
  const socks = /^socks5h?:$/.test(u.protocol);
  if (!socks && !/^https?:$/.test(u.protocol)) throw new Error(`unsupported proxy protocol ${u.protocol} (socks5, http, https)`);
  if (socks && (u.username || u.password)) throw new Error('socks5 with a login is not supported: Chromium cannot authenticate SOCKS5; use an http proxy');
  const mullvad = u.hostname.endsWith('.mullvad.net');
  const port = Number(u.port) || (socks ? 1080 : u.protocol === 'https:' ? 443 : 80);
  const [pool, country] = tag ? tag.split(':') : [mullvad ? 'mullvad' : 'proxy', mullvad ? (u.hostname.match(/^([a-z]{2})-/)?.[1] ?? null) : null];
  // serp-api's id: the relay name without Mullvad's suffixes, else host:port
  const name = u.hostname.replace('.relays.mullvad.net', '').replace('-wg-socks5', '') + (mullvad ? '' : `:${port}`);
  const exit: Exit = { name, pool, country: country ?? null, public_ip: null, up: true };
  if (socks) return { exit, url: target, dispatcher: socksDispatcher(u.hostname, port), chromeArg: `--proxy-server=socks5://${u.hostname}:${port}` };
  const auth = u.username ? { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) } : undefined;
  return { exit, url: target, dispatcher: new ProxyAgent(target), chromeArg: `--proxy-server=${u.protocol}//${u.hostname}:${port}`, auth };
}

// The exits file's text → routes. Every bad line is named with its number; `direct` is always there (the exam runs on it) even when the file has no such line.
export function parseExits(text: string): Route[] {
  const routes: Route[] = [];
  const errors: string[] = [];
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    try {
      const route = parseLine(line);
      if (routes.some((r) => r.exit.name === route.exit.name)) throw new Error(`exit "${route.exit.name}" is listed twice`);
      routes.push(route);
    } catch (e) {
      errors.push(`line ${i + 1}: ${(e as Error).message}`);
    }
  });
  if (errors.length) throw new Error(errors.join('; '));
  return routes.some((r) => r.exit.name === 'direct') ? routes : [DIRECT(), ...routes];
}

export function loadExits(file: string) {
  let routes: Route[];
  try {
    routes = parseExits(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`EXITS_FILE ${file}: ${(e as Error).message}`);
  }
  ROUTES.splice(0, ROUTES.length, ...routes);
  EXITS.splice(0, EXITS.length, ...routes.map((r) => r.exit));
}

export const routeOf = (name?: string) => ROUTES.find((r) => r.exit.name === name) ?? ROUTES.find((r) => r.exit.name === 'direct') ?? ROUTES[0];

// An IP echo answers a bare IP or Cloudflare-trace style lines (`ip=1.2.3.4`).
export function parseIp(body: string): string | null {
  const line = body.split('\n').map((l) => l.trim()).find((l) => l.startsWith('ip='));
  const ip = (line ? line.slice(3) : body).trim();
  return isIP(ip) ? ip : null;
}

// The IP echo through one exit. A proxy exit that fails is down; a direct exit that fails keeps its last IP (the echo itself may be what is unreachable).
// true = the exit works. Returns when it is settled; fires 'change' when the IP or the exit's state moved.
async function check(route: Route): Promise<boolean> {
  const { url, timeoutMs, log } = ECHO!;
  const e = route.exit;
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    const res = route.dispatcher ? ((await undiciFetch(url, { dispatcher: route.dispatcher, signal })) as unknown as Response) : await fetch(url, { signal });
    const ip = parseIp(await res.text());
    if (!res.ok || !ip) throw new Error(`HTTP ${res.status}, no IP in the answer`);
    const changed = e.public_ip !== ip || !e.up;
    Object.assign(e, { public_ip: ip, up: true });
    if (changed) exitsChanged.dispatchEvent(new Event('change'));
    return true;
  } catch (err) {
    log(`exit IP check failed (${e.name}, ${url}): ${(err as Error).message}`);
    if (route.url) {
      const changed = e.up;
      e.up = false;
      if (changed) exitsChanged.dispatchEvent(new Event('change'));
    }
    return !route.url;
  }
}

//========== MAIN ==========
// Looks up every exit's public IP at start (the first claim must carry them) and again every `everyMs`; a proxy exit whose echo fails is down until a check finds it up.
export async function startExitChecks(url: string, everyMs: number, timeoutMs: number, log: (m: string) => void) {
  ECHO = { url, timeoutMs, log };
  const all = () => Promise.all(ROUTES.map(check));
  await all();
  setInterval(() => void all(), everyMs).unref();
}

// A job through a proxy exit ended `network`: is the exit itself dead? (The same echo check; it marks the exit down when it fails.)
export const probeExit = check;
