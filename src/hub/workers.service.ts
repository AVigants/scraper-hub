import { Injectable } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import type { WorkerStats } from '../contract/index.js';
import { Db } from './db.js';
import { hashKey, newKey } from './keys.js';

export type WorkerRow = { id: number; name: string; labels: string; version: string | null; last_seen: string | null; exam_at: string | null };

const COLS = 'id, name, labels, version, last_seen, exam_at';

@Injectable()
export class WorkersService {
  private readonly cache = new Map<number, Set<string>>(); // worker id → labels (what claim() looks at on every wake-up)
  private readonly latest = new Map<number, WorkerStats>(); // what each worker said about itself in its last claim (BigQuery fleet rows)

  constructor(private readonly db: Db) {}

  create(name: string): string {
    const key = newKey('shw');
    this.db.prepare('INSERT INTO workers (name, key_hash, created_at) VALUES (?, ?, ?)').run(name, hashKey(key), new Date().toISOString());
    return key;
  }

  // POST /v1/worker/enroll: a new key for `name`. A name that exists (a rebuilt box) loses its old key, its labels and its exam: it sits the exam again.
  enroll(name: string): string {
    const key = newKey('shw');
    const old = this.db.prepare('SELECT id FROM workers WHERE name = ?').get(name) as { id: number } | undefined;
    if (!old) return this.db.prepare('INSERT INTO workers (name, key_hash, created_at) VALUES (?, ?, ?)').run(name, hashKey(key), new Date().toISOString()), key;
    this.db.prepare("UPDATE workers SET key_hash = ?, labels = '[]', exam_at = NULL, exam_token = NULL, degraded = 0, version = NULL WHERE id = ?").run(hashKey(key), old.id);
    this.cache.delete(old.id);
    return key;
  }

  // The hub's ENROLL_TOKEN, compared without leaking its length or prefix; unset = nobody can enroll.
  tokenOk(bearer: string | undefined) {
    const want = config().enrollToken;
    const digest = (s: string) => createHash('sha256').update(s).digest();
    return !!want && !!bearer && timingSafeEqual(digest(bearer), digest(want));
  }

  byKey(key: string) {
    return this.db.prepare(`SELECT ${COLS} FROM workers WHERE key_hash = ?`).get(hashKey(key)) as WorkerRow | undefined;
  }

  seen(id: number) {
    this.db.prepare('UPDATE workers SET last_seen = ? WHERE id = ?').run(new Date().toISOString(), id);
  }

  labels(id: number): Set<string> {
    let set = this.cache.get(id);
    if (!set) {
      const r = this.db.prepare('SELECT labels FROM workers WHERE id = ?').get(id) as { labels: string } | undefined;
      this.cache.set(id, (set = new Set(JSON.parse(r?.labels ?? '[]') as string[])));
    }
    return set;
  }

  setLabels(id: number, labels: Iterable<string>) {
    const sorted = [...new Set(labels)].sort();
    this.db.prepare('UPDATE workers SET labels = ? WHERE id = ?').run(JSON.stringify(sorted), id);
    this.cache.set(id, new Set(sorted));
  }

  setVersion(id: number, version: string) {
    this.db.prepare('UPDATE workers SET version = ? WHERE id = ?').run(version, id);
  }

  setStats(id: number, stats: WorkerStats) {
    this.latest.set(id, stats);
  }

  stats(id: number) {
    return this.latest.get(id);
  }
}
