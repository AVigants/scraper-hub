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
  ssrfAllowHosts: parseAllowHosts(), // tests only
});
