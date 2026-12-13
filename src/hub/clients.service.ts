import { Injectable } from '@nestjs/common';
import { Db } from './db.js';
import { hashKey, newKey } from './keys.js';

export type ClientRow = { id: number; name: string; priority_cap: number; created_at: string };

@Injectable()
export class ClientsService {
  constructor(private readonly db: Db) {}

  // the key is returned once; only its sha256 is stored
  create(name: string, priorityCap = 5): string {
    const key = newKey('shk');
    this.db
      .prepare('INSERT INTO clients (name, key_hash, priority_cap, created_at) VALUES (?, ?, ?, ?)')
      .run(name, hashKey(key), priorityCap, new Date().toISOString());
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
      .get(hashKey(key)) as ClientRow | undefined;
  }
}
