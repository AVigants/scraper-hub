import { Injectable } from '@nestjs/common';
import { Db } from './db.js';
import { hashKey, newKey } from './keys.js';

export type WorkerRow = { id: number; name: string; labels: string; version: string | null; last_seen: string | null };

@Injectable()
export class WorkersService {
  constructor(private readonly db: Db) {}

  create(name: string): string {
    const key = newKey('shw');
    this.db.prepare('INSERT INTO workers (name, key_hash, created_at) VALUES (?, ?, ?)').run(name, hashKey(key), new Date().toISOString());
    return key;
  }

  byKey(key: string) {
    return this.db.prepare('SELECT id, name, labels, version, last_seen FROM workers WHERE key_hash = ?').get(hashKey(key)) as WorkerRow | undefined;
  }

  seen(id: number) {
    this.db.prepare('UPDATE workers SET last_seen = ? WHERE id = ?').run(new Date().toISOString(), id);
  }

  // Labels are what the worker declares (slice 06 replaces them with exam-verified ones).
  declare(id: number, labels: string[], version: string) {
    this.db.prepare('UPDATE workers SET labels = ?, version = ? WHERE id = ?').run(JSON.stringify(labels), version, id);
  }
}
