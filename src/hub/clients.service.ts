import { Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { Db } from './db.js';

export type ClientRow = { id: number; name: string; priority_cap: number; created_at: string };

const hash = (key: string) => createHash('sha256').update(key).digest('hex');

@Injectable()
export class ClientsService {
  constructor(private readonly db: Db) {}

  // the key is returned once; only its sha256 is stored
  create(name: string, priorityCap = 5): string {
    const key = 'shk_' + randomBytes(24).toString('base64url');
    this.db
      .prepare('INSERT INTO clients (name, key_hash, priority_cap, created_at) VALUES (?, ?, ?, ?)')
      .run(name, hash(key), priorityCap, new Date().toISOString());
    return key;
  }

  list() {
    return this.db.prepare('SELECT id, name, priority_cap, created_at FROM clients ORDER BY id').all() as ClientRow[];
  }

  revoke(name: string): boolean {
    return this.db.prepare('DELETE FROM clients WHERE name = ?').run(name).changes > 0;
  }

  byKey(key: string) {
    return this.db
      .prepare('SELECT id, name, priority_cap, created_at FROM clients WHERE key_hash = ?')
      .get(hash(key)) as ClientRow | undefined;
  }
}
