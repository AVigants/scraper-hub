//========== IMPORTS ==========
import { readdirSync, readFileSync } from 'node:fs';
import type { WorkerStats } from '../contract/index.js';
import { browserCount } from './browsers.js';

//========== VARIABLES ==========
const TTL_MS = 500; // the /proc scan runs at most this often, however fast the worker polls
const PAGE_BYTES = 4096;
let cache: { at: number; rss: number; chromium: number } | null = null;

//========== HELPER FUNCTIONS ==========
// This process and everything it started (Chromium and its children, Xvfb): RSS in bytes, and how many of them are Chromium.
// shortcut: Linux /proc only (a worker elsewhere reports the process's own RSS and 0 Chromium).
function tree() {
  const procs = new Map<number, { ppid: number; comm: string; rss: number }>();
  try {
    for (const d of readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const s = readFileSync(`/proc/${d}/stat`, 'utf8');
        const comm = s.slice(s.indexOf('(') + 1, s.lastIndexOf(')'));
        const f = s.slice(s.lastIndexOf(')') + 2).split(' '); // f[0] state, f[1] ppid, f[21] rss in pages
        procs.set(Number(d), { ppid: Number(f[1]), comm, rss: Number(f[21]) * PAGE_BYTES });
      } catch {} // the process ended while we looked
    }
  } catch {
    return { rss: process.memoryUsage.rss(), chromium: 0 };
  }
  const mine = new Set([process.pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, p] of procs) if (!mine.has(pid) && mine.has(p.ppid)) (mine.add(pid), (grew = true));
  }
  let rss = 0;
  let chromium = 0;
  for (const pid of mine) {
    const p = procs.get(pid);
    if (!p) continue;
    rss += p.rss;
    if (pid !== process.pid && p.comm !== 'Xvfb') chromium++;
  }
  return { rss, chromium };
}

//========== MAIN ==========
export function workerStats(slots: number, sha: string): WorkerStats {
  if (!cache || Date.now() - cache.at > TTL_MS) cache = { at: Date.now(), ...tree() };
  return { slots, browsers: browserCount(), rss_bytes: cache.rss, chromium: cache.chromium, sha };
}
