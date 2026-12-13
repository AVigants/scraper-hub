import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { config } from './config.js';

// html / headers / cookies / console of a result live outside SQLite, one gzipped JSON file per attempt.
// shortcut: sync gzip blocks the event loop for tens of ms on a 5 MB page; move to a worker thread if that shows up.
export function writeExtras(attemptId: string, extras: object): string {
  const rel = join('extras', `${attemptId}.json.gz`);
  const file = join(config().dataDir, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, gzipSync(JSON.stringify(extras)));
  return rel;
}

export const readExtras = (rel: string): object => JSON.parse(gunzipSync(readFileSync(join(config().dataDir, rel))).toString('utf8'));
