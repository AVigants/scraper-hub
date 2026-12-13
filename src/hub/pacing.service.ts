import { Injectable } from '@nestjs/common';
import { type HostRule } from '../contract/index.js';
import { config } from './config.js';
import { Db } from './db.js';

const BLOCKS_TO_BENCH = 3;
type Led = { ok: number; fail: number; streak: number; benchedUntil: number };

const key = (ip: string, site: string) => `${ip}\0${site}`;

// shortcut: ledger rows are never pruned (one per exit IP x site) and a restart forgets open gaps; prune by last_at when the table grows.
// Everything keyed on (exit IP, site): the ledger (persisted: 3 blocks in a row bench the IP there), the pacing gap and the in-flight
// count (memory only, in-flight rebuilt from running attempts at boot), and the host rules (persisted).
@Injectable()
export class Pacing {
  private readonly ledger = new Map<string, Led>();
  private readonly hosts = new Map<string, HostRule>();
  private readonly nextAt = new Map<string, number>(); // epoch ms: the earliest next start
  private readonly inflight = new Map<string, number>();
  private readonly benches = new Set<string>(); // ledger keys that were benched when last looked at
  private readonly listeners = new Set<() => void>();

  constructor(private readonly db: Db) {
    for (const r of db.prepare('SELECT exit_ip, site, ok, fail, streak, benched_until FROM ledger').all() as { exit_ip: string; site: string; ok: number; fail: number; streak: number; benched_until: string | null }[]) {
      const benchedUntil = r.benched_until ? Date.parse(r.benched_until) : 0;
      this.ledger.set(key(r.exit_ip, r.site), { ok: r.ok, fail: r.fail, streak: r.streak, benchedUntil });
      if (benchedUntil > Date.now()) this.benches.add(key(r.exit_ip, r.site));
    }
    for (const r of db.prepare('SELECT site, gap_floor_ms, max_parallel, note FROM hosts').all() as (HostRule & { site: string })[]) this.hosts.set(r.site, r);
    for (const r of db.prepare("SELECT a.exit_ip, j.site FROM jobs j JOIN attempts a ON a.id = j.attempt_id WHERE j.status = 'running' AND a.exit_ip IS NOT NULL AND j.site IS NOT NULL").all() as { exit_ip: string; site: string }[]) this.start(r.exit_ip, r.site, 0, [0, 0]);
  }

  // A host rule changed: held claims look again.
  onChange(fn: () => void) {
    this.listeners.add(fn);
  }

  // ---- host rules
  rule(site: string): HostRule {
    return this.hosts.get(site) ?? { gap_floor_ms: 0, max_parallel: config().maxParallel, note: null };
  }

  hasRule(site: string) {
    return this.hosts.has(site);
  }

  putRule(site: string, rule: HostRule) {
    this.db.prepare('INSERT INTO hosts (site, gap_floor_ms, max_parallel, note) VALUES (?, ?, ?, ?) ON CONFLICT (site) DO UPDATE SET gap_floor_ms = excluded.gap_floor_ms, max_parallel = excluded.max_parallel, note = excluded.note').run(site, rule.gap_floor_ms, rule.max_parallel, rule.note);
    this.hosts.set(site, rule);
    for (const fn of this.listeners) fn();
  }

  deleteRule(site: string) {
    this.db.prepare('DELETE FROM hosts WHERE site = ?').run(site);
    const had = this.hosts.delete(site);
    for (const fn of this.listeners) fn();
    return had;
  }

  // ---- ledger
  isBenched(ip: string, site: string, now = Date.now()) {
    return (this.ledger.get(key(ip, site))?.benchedUntil ?? 0) > now;
  }

  // Benched (ip, site) pairs right now: [ip, site, until].
  benched(now = Date.now()): [string, string, number][] {
    const out: [string, string, number][] = [];
    for (const k of this.benches) {
      const until = this.ledger.get(k)!.benchedUntil;
      if (until <= now) this.benches.delete(k);
      else out.push([...(k.split('\0') as [string, string]), until]);
    }
    return out;
  }

  // An applied result on (ip, site): ok resets the streak, blocked adds to it; other outcomes say nothing about the IP.
  record(ip: string, site: string, outcome: string) {
    if (outcome !== 'ok' && outcome !== 'blocked') return;
    const k = key(ip, site);
    const l = this.ledger.get(k) ?? { ok: 0, fail: 0, streak: 0, benchedUntil: 0 };
    if (outcome === 'ok') (l.ok++, (l.streak = 0));
    else {
      l.fail++;
      if (++l.streak >= BLOCKS_TO_BENCH) {
        l.benchedUntil = Date.now() + config().benchMs;
        l.streak = 0; // after the bench it takes 3 more blocks
        this.benches.add(k);
      }
    }
    this.ledger.set(k, l);
    this.db
      .prepare('INSERT INTO ledger (exit_ip, site, ok, fail, streak, benched_until, last_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (exit_ip, site) DO UPDATE SET ok = excluded.ok, fail = excluded.fail, streak = excluded.streak, benched_until = excluded.benched_until, last_at = excluded.last_at')
      .run(ip, site, l.ok, l.fail, l.streak, l.benchedUntil ? new Date(l.benchedUntil).toISOString() : null, new Date().toISOString());
  }

  // ---- pacing
  // When may (ip, site) start another job: 0 or a past time = now; a later time = when its bench / gap ends; Infinity = it is at
  // max_parallel (the wake-up is a job finishing, not a clock).
  opensAt(ip: string, site: string, now = Date.now()): number {
    const k = key(ip, site);
    if ((this.inflight.get(k) ?? 0) >= this.rule(site).max_parallel) return Infinity;
    const at = Math.max(this.ledger.get(k)?.benchedUntil ?? 0, this.nextAt.get(k) ?? 0);
    if (at <= now) this.nextAt.delete(k);
    return at;
  }

  // A job starts on (ip, site): the next start waits random(gap_ms), at least the host's floor.
  start(ip: string, site: string, now: number, gap: [number, number]) {
    const k = key(ip, site);
    this.inflight.set(k, (this.inflight.get(k) ?? 0) + 1);
    const wait = Math.max(gap[0] + Math.random() * (gap[1] - gap[0]), this.rule(site).gap_floor_ms);
    if (wait > 0) this.nextAt.set(k, now + wait);
  }

  release(ip: string | null, site: string | null) {
    if (!ip || !site) return;
    const k = key(ip, site);
    const n = (this.inflight.get(k) ?? 0) - 1;
    if (n > 0) this.inflight.set(k, n);
    else this.inflight.delete(k);
  }
}
