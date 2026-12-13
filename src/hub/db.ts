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
      PRAGMA busy_timeout = 5000; -- the key CLI runs against a live hub: wait for its write lock instead of failing at once
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS clients (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        key_hash TEXT NOT NULL UNIQUE,
        priority_cap INTEGER NOT NULL DEFAULT 5,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workers (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        key_hash TEXT NOT NULL UNIQUE,
        labels TEXT NOT NULL DEFAULT '[]',
        version TEXT,
        last_seen TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        client_id INTEGER NOT NULL,
        spec TEXT NOT NULL,
        engine TEXT NOT NULL,
        lane TEXT NOT NULL,
        status TEXT NOT NULL,
        deadline_at TEXT NOT NULL,
        attempt_id TEXT,
        lease_until TEXT,
        result_id INTEGER,
        error_class TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        finished_at TEXT,
        batch_id TEXT,
        site TEXT,
        labels TEXT
      );
      CREATE INDEX IF NOT EXISTS jobs_status_id ON jobs (status, id);
      CREATE TABLE IF NOT EXISTS batches (
        id TEXT PRIMARY KEY,
        client_id INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS attempts (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        n INTEGER NOT NULL,
        worker_id INTEGER NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        outcome TEXT,
        http_status INTEGER,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS attempts_job ON attempts (job_id, n);
      CREATE TABLE IF NOT EXISTS results (
        id INTEGER PRIMARY KEY,
        attempt_id TEXT NOT NULL UNIQUE,
        outcome TEXT NOT NULL,
        http_status INTEGER,
        final_url TEXT,
        scraped_at TEXT NOT NULL,
        data TEXT,
        extras_path TEXT,
        meta TEXT NOT NULL
      );
    `);
    // Databases made before slice 03 lack these columns (CREATE TABLE IF NOT EXISTS leaves them alone).
    const cols = (this.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).map((c) => c.name);
    for (const c of ['batch_id', 'site', 'labels']) if (!cols.includes(c)) this.exec(`ALTER TABLE jobs ADD COLUMN ${c} TEXT`);
    // Slice 04: identity (cache + dedup), joined_to (the execution a ticket shares), cached.
    for (const c of ['identity', 'joined_to']) if (!cols.includes(c)) this.exec(`ALTER TABLE jobs ADD COLUMN ${c} TEXT`);
    if (!cols.includes('cached')) this.exec('ALTER TABLE jobs ADD COLUMN cached INTEGER NOT NULL DEFAULT 0');
    const rcols = (this.prepare('PRAGMA table_info(results)').all() as { name: string }[]).map((c) => c.name);
    for (const c of ['identity', 'stored_at']) if (!rcols.includes(c)) this.exec(`ALTER TABLE results ADD COLUMN ${c} TEXT`);
    this.exec(`
      CREATE INDEX IF NOT EXISTS jobs_identity ON jobs (identity, status);
      CREATE INDEX IF NOT EXISTS jobs_joined ON jobs (joined_to);
      CREATE INDEX IF NOT EXISTS jobs_finished ON jobs (finished_at);
      CREATE INDEX IF NOT EXISTS results_identity ON results (identity, id);
    `);
    // Slice 05: which exit ran an attempt, the exits workers report, the ledger per (exit IP, site), host rules.
    const acols = (this.prepare('PRAGMA table_info(attempts)').all() as { name: string }[]).map((c) => c.name);
    for (const c of ['exit_name', 'exit_ip']) if (!acols.includes(c)) this.exec(`ALTER TABLE attempts ADD COLUMN ${c} TEXT`);
    this.exec(`
      CREATE TABLE IF NOT EXISTS exits (
        worker_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        pool TEXT NOT NULL,
        country TEXT,
        public_ip TEXT,
        checked_at TEXT NOT NULL,
        PRIMARY KEY (worker_id, name)
      );
      CREATE TABLE IF NOT EXISTS ledger (
        exit_ip TEXT NOT NULL,
        site TEXT NOT NULL,
        ok INTEGER NOT NULL DEFAULT 0,
        fail INTEGER NOT NULL DEFAULT 0,
        streak INTEGER NOT NULL DEFAULT 0,
        benched_until TEXT,
        last_at TEXT NOT NULL,
        PRIMARY KEY (exit_ip, site)
      );
      CREATE TABLE IF NOT EXISTS hosts (
        site TEXT PRIMARY KEY,
        gap_floor_ms INTEGER NOT NULL DEFAULT 0,
        max_parallel INTEGER NOT NULL DEFAULT 1,
        note TEXT
      );
    `);
    // Slice 06: labels come from the exam. workers.exam_at = when the last exam was graded (null = never: only exam jobs until then),
    // exam_token = the exam running now; jobs.exam = the exam token of an exam job.
    const wcols = (this.prepare('PRAGMA table_info(workers)').all() as { name: string }[]).map((c) => c.name);
    for (const c of ['exam_at', 'exam_token']) if (!wcols.includes(c)) this.exec(`ALTER TABLE workers ADD COLUMN ${c} TEXT`);
    if (!wcols.includes('degraded')) this.exec('ALTER TABLE workers ADD COLUMN degraded INTEGER NOT NULL DEFAULT 0');
    if (!(this.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).some((c) => c.name === 'exam')) this.exec('ALTER TABLE jobs ADD COLUMN exam TEXT');
    this.exec(`
      CREATE TABLE IF NOT EXISTS exams (
        token TEXT PRIMARY KEY,
        worker_id INTEGER NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL,
        tests TEXT NOT NULL,
        started_at TEXT NOT NULL
      );
    `);
    // Slice 08: rows for BigQuery, written in the transaction of the attempt or job they describe. AUTOINCREMENT: an id is never reused (it is the insertId).
    this.exec(`
      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tbl TEXT NOT NULL,
        row TEXT NOT NULL,
        created_at TEXT NOT NULL,
        sent_at TEXT,
        failed INTEGER NOT NULL DEFAULT 0,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS outbox_unsent ON outbox (tbl, id) WHERE sent_at IS NULL AND failed = 0;
      CREATE INDEX IF NOT EXISTS outbox_created ON outbox (created_at);
    `);
    this.exec(`
      CREATE INDEX IF NOT EXISTS jobs_batch ON jobs (batch_id, id);
      CREATE INDEX IF NOT EXISTS jobs_lane_status ON jobs (lane, status);
      CREATE INDEX IF NOT EXISTS jobs_deadline ON jobs (status, deadline_at);
    `);
  }

  // Run fn in one transaction (all sync: nothing else touches the db in between).
  tx<T>(fn: () => T): T {
    this.exec('BEGIN');
    try {
      const out = fn();
      this.exec('COMMIT');
      return out;
    } catch (e) {
      this.exec('ROLLBACK');
      throw e;
    }
  }

  onModuleDestroy() {
    this.close();
  }
}
