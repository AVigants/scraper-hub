import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

// One connection shared by all services. Each table lives here so foreign keys see each other.
@Injectable()
export class Db extends DatabaseSync implements OnModuleDestroy {
  constructor() {
    const { dataDir } = config();
    mkdirSync(dataDir, { recursive: true });
    super(join(dataDir, 'hub.db'));
    this.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS clients (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        key_hash TEXT NOT NULL UNIQUE,
        priority_cap INTEGER NOT NULL DEFAULT 5,
        created_at TEXT NOT NULL
      );
    `);
  }

  onModuleDestroy() {
    this.close();
  }
}
