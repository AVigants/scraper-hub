//========== IMPORTS ==========
import { isIP } from 'node:net';
import type { Exit } from '../contract/index.js';

//========== VARIABLES ==========
// Only `direct` until slice 07 adds proxy exits. The hub keys its ledger and pacing on public_ip, so it must be right.
export const EXITS: Exit[] = [{ name: 'direct', pool: 'direct', country: null, public_ip: null }];
// Fires 'change' when a check finds another IP: the claim loop drops its held claim and sends the new exits at once.
export const exitsChanged = new EventTarget();

//========== HELPER FUNCTIONS ==========
// An IP echo answers a bare IP or Cloudflare-trace style lines (`ip=1.2.3.4`).
export function parseIp(body: string): string | null {
  const line = body.split('\n').map((l) => l.trim()).find((l) => l.startsWith('ip='));
  const ip = (line ? line.slice(3) : body).trim();
  return isIP(ip) ? ip : null;
}

async function check(url: string, timeoutMs: number, log: (m: string) => void) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const ip = parseIp(await res.text());
    if (!res.ok || !ip) throw new Error(`HTTP ${res.status}, no IP in the answer`);
    const changed = EXITS.some((e) => e.public_ip !== ip);
    for (const e of EXITS) e.public_ip = ip;
    if (changed) exitsChanged.dispatchEvent(new Event('change'));
  } catch (e) {
    log(`exit IP check failed (${url}): ${(e as Error).message}`); // keeps the last known IP
  }
}

//========== MAIN ==========
// Looks up the public IP at start (the first claim must carry it) and again every `everyMs`.
export async function startExitChecks(url: string, everyMs: number, timeoutMs: number, log: (m: string) => void) {
  await check(url, timeoutMs, log);
  setInterval(() => void check(url, timeoutMs, log), everyMs).unref();
}
