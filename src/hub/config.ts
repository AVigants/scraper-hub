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
  examOff: process.env.EXAM_OFF === '1', // tests of earlier slices only: no exams, labels as the worker declares them
  examEveryMs: Number(process.env.EXAM_EVERY_MS || 86_400_000), // a worker sits its exam again this long after the last one
  examRetryMs: Number(process.env.EXAM_RETRY_MS || 3000), // a worker that lost its labels (launch failure, failed static exam) sits it again this often
  examDelayMs: Number(process.env.EXAM_DELAY_MS || 1500), // the exam's delayed-content page
  examChallengeMs: Number(process.env.EXAM_CHALLENGE_MS || 4000), // the exam's challenge page clears this long after its first hit
  enrollToken: process.env.ENROLL_TOKEN || '', // unset = POST /v1/worker/enroll answers 404
  fleetEveryMs: Number(process.env.FLEET_EVERY_MS || 60_000),
  // BigQuery logger (slice 08): off unless BQ_PROJECT is set. BQ_API / BQ_TOKEN_URL point tests at a fake.
  bq: process.env.BQ_PROJECT
    ? {
        project: process.env.BQ_PROJECT,
        dataset: process.env.BQ_DATASET || 'scraperhub',
        location: process.env.BQ_LOCATION || 'EU',
        api: process.env.BQ_API || 'https://bigquery.googleapis.com/bigquery/v2',
        tokenUrl: process.env.BQ_TOKEN_URL || '',
        flushMs: Number(process.env.BQ_FLUSH_MS || 60_000),
        timeoutMs: Number(process.env.BQ_TIMEOUT_MS || 10_000), // each request to BigQuery (and to the token endpoint)
      }
    : undefined,
  ssrfAllowHosts: parseAllowHosts(), // tests only
});
