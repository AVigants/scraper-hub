import { parseAllowHosts } from '../contract/ssrf.js';

// Config comes from env with these defaults only (alpha trap: a Dockerfile ENV silently beat .env).
export const config = () => ({
  port: Number(process.env.PORT || 3060),
  bind: process.env.BIND || '127.0.0.1',
  dataDir: process.env.DATA_DIR || './data',
  leaseMs: Number(process.env.LEASE_MS || 60_000),
  claimHoldMs: Number(process.env.CLAIM_HOLD_MS ?? 25_000),
  priorityCapTotal: Number(process.env.PRIORITY_CAP_TOTAL || 20),
  retentionHours: Number(process.env.RETENTION_HOURS || 72),
  maxParallel: Number(process.env.MAX_PARALLEL || 1), // default max_parallel of a site with no host rule
  benchMs: Number(process.env.BENCH_MS || 3_600_000),
  onlineMs: Number(process.env.ONLINE_MS || 120_000),
  ssrfAllowHosts: parseAllowHosts(), // tests only
});
