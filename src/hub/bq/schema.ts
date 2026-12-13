// BigQuery tables (blueprint "BigQuery logger"): day-partitioned on ts, clustered for the usual Grafana filters.
// Never exported: job headers, cookies, script, extras. `tags` is a JSON column (the row carries it as a JSON string).
type Field = { name: string; type: 'STRING' | 'INTEGER' | 'FLOAT' | 'BOOLEAN' | 'TIMESTAMP' | 'JSON'; mode?: 'REQUIRED' };
const f = (name: Field['name'], type: Field['type'], mode?: 'REQUIRED'): Field => ({ name, type, ...(mode && { mode }) });

export const TABLES = {
  attempts: {
    cluster: ['site', 'worker'],
    fields: [
      f('ts', 'TIMESTAMP', 'REQUIRED'), f('job', 'STRING', 'REQUIRED'), f('n', 'INTEGER'), f('client', 'STRING'), f('lane', 'STRING'), f('site', 'STRING'), f('url', 'STRING'),
      f('worker', 'STRING'), f('exit', 'STRING'), f('exit_ip', 'STRING'), f('engine', 'STRING'), f('headless', 'BOOLEAN'),
      f('outcome', 'STRING'), f('http_status', 'INTEGER'), f('error', 'STRING'),
      f('queue_ms', 'INTEGER'), f('nav_ms', 'INTEGER'), f('challenge_ms', 'INTEGER'), f('script_ms', 'INTEGER'), f('total_ms', 'INTEGER'),
      f('bytes', 'INTEGER'), f('worker_sha', 'STRING'), f('tags', 'JSON'),
    ],
  },
  jobs: {
    cluster: ['client', 'site'],
    fields: [
      f('ts', 'TIMESTAMP', 'REQUIRED'), f('ticket', 'STRING', 'REQUIRED'), f('batch', 'STRING'), f('client', 'STRING'), f('lane', 'STRING'), f('site', 'STRING'),
      f('outcome', 'STRING'), f('cached', 'BOOLEAN'), f('attempts', 'INTEGER'), f('worker_errors', 'INTEGER'), f('ms', 'INTEGER'), f('tags', 'JSON'),
    ],
  },
  fleet: {
    cluster: ['worker'],
    fields: [
      f('ts', 'TIMESTAMP', 'REQUIRED'), f('kind', 'STRING', 'REQUIRED'), f('worker', 'STRING'), f('version', 'STRING'), f('sha', 'STRING'),
      f('slots', 'INTEGER'), f('busy', 'INTEGER'), f('browsers', 'INTEGER'), f('rss_bytes', 'INTEGER'), f('chromium', 'INTEGER'),
      f('queued_exam', 'INTEGER'), f('queued_priority', 'INTEGER'), f('queued_bulk', 'INTEGER'), f('oldest_queued_s', 'INTEGER'), f('workers_online', 'INTEGER'),
    ],
  },
} as const;
export type Tbl = keyof typeof TABLES;
export const TBLS = Object.keys(TABLES) as Tbl[];
