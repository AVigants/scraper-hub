//========== IMPORTS ==========
import { readFileSync } from 'node:fs';
import { parseAllowHosts } from '../contract/index.js';
import { runLoop } from './loop.js';

//========== VARIABLES ==========
const HUB_URL = (process.env.HUB_URL ?? '').replace(/\/$/, '');
const WORKER_KEY = process.env.WORKER_KEY ?? '';
const WORKER_NAME = process.env.WORKER_NAME || 'worker';
const SLOTS = Number(process.env.SLOTS || 1);
const POLL_MS = Number(process.env.POLL_MS || 500);
const VERSION = (JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string }).version;

//========== HELPER FUNCTIONS ==========
function die(msg: string): never {
  console.error(`worker: ${msg}`);
  process.exit(1);
}

//========== MAIN ==========
if (!HUB_URL) die('HUB_URL is required');
if (!WORKER_KEY) die('WORKER_KEY is required (npm run key -- worker <name>)');
if (!Number.isInteger(SLOTS) || SLOTS < 1) die('SLOTS must be a positive integer');

// A killed worker needs no cleanup: its leases expire and the hub re-queues the jobs.
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

console.log(`worker ${WORKER_NAME} ready (slots=${SLOTS}, hub=${HUB_URL})`);
await runLoop({ hubUrl: HUB_URL, key: WORKER_KEY, name: WORKER_NAME, slots: SLOTS, pollMs: POLL_MS, allowHosts: parseAllowHosts(), version: VERSION });
