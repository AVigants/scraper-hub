//========== IMPORTS ==========
import { readFileSync } from 'node:fs';
import { parseAllowHosts } from '../contract/index.js';
import { closeAll } from './browsers.js';
import { startExitChecks } from './exits.js';
import { runLoop } from './loop.js';

//========== VARIABLES ==========
const HUB_URL = (process.env.HUB_URL ?? '').replace(/\/$/, '');
const WORKER_KEY = process.env.WORKER_KEY ?? '';
const WORKER_NAME = process.env.WORKER_NAME || 'worker';
const SLOTS = Number(process.env.SLOTS || 1);
const POLL_MS = Number(process.env.POLL_MS || 500);
const EXIT_IP_URL = process.env.EXIT_IP_URL || 'https://1.1.1.1/cdn-cgi/trace';
const EXIT_CHECK_MS = Number(process.env.EXIT_CHECK_MS || 1_800_000);
const EXIT_IP_TIMEOUT_MS = Number(process.env.EXIT_IP_TIMEOUT_MS || 3000);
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

// A stopped worker's leases expire and the hub re-queues its jobs; its browsers and Xvfb must not outlive it.
const stop = () => void closeAll().finally(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

await startExitChecks(EXIT_IP_URL, EXIT_CHECK_MS, EXIT_IP_TIMEOUT_MS, (m) => console.log(new Date().toISOString(), m));
console.log(`worker ${WORKER_NAME} ready (slots=${SLOTS}, hub=${HUB_URL})`);
await runLoop({ hubUrl: HUB_URL, key: WORKER_KEY, name: WORKER_NAME, slots: SLOTS, pollMs: POLL_MS, allowHosts: parseAllowHosts(), version: VERSION });
