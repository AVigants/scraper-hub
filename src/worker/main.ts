//========== IMPORTS ==========
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseAllowHosts } from '../contract/index.js';
import { closeAll } from './browsers.js';
import { startExitChecks } from './exits.js';
import { runLoop } from './loop.js';

//========== VARIABLES ==========
const HUB_URL = (process.env.HUB_URL ?? '').replace(/\/$/, '');
let WORKER_KEY = process.env.WORKER_KEY ?? '';
const ENROLL_TOKEN = process.env.ENROLL_TOKEN ?? '';
const DATA_DIR = process.env.DATA_DIR || './data';
const KEY_FILE = join(DATA_DIR, 'worker-key');
const WORKER_NAME = process.env.WORKER_NAME || 'worker';
const SLOTS = Number(process.env.SLOTS || 1);
const POLL_MS = Number(process.env.POLL_MS || 500);
const EXIT_IP_URL = process.env.EXIT_IP_URL || 'https://1.1.1.1/cdn-cgi/trace';
const EXIT_CHECK_MS = Number(process.env.EXIT_CHECK_MS || 1_800_000);
const EXIT_IP_TIMEOUT_MS = Number(process.env.EXIT_IP_TIMEOUT_MS || 3000);
const VERSION = process.env.WORKER_VERSION || (JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string }).version; // WORKER_VERSION: tests (a new version means a new exam)

//========== HELPER FUNCTIONS ==========
// The commit this worker runs: GIT_SHA (a container has no .git), else the checkout's HEAD.
function gitSha() {
  if (process.env.GIT_SHA) return process.env.GIT_SHA.slice(0, 40);
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: new URL('.', import.meta.url), encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'unknown';
  } catch {
    return 'unknown';
  }
}

function die(msg: string): never {
  console.error(`worker: ${msg}`);
  process.exit(1);
}

// No WORKER_KEY: the key saved in DATA_DIR by an earlier enrollment, else enroll now with ENROLL_TOKEN and save the key (the hub shows it once).
// shortcut: a saved key the hub no longer accepts (re-enrolled elsewhere) is not replaced: delete the file and restart.
async function enroll(): Promise<string> {
  try {
    const saved = readFileSync(KEY_FILE, 'utf8').trim();
    if (saved) return saved;
  } catch {}
  const res = await fetch(`${HUB_URL}/v1/worker/enroll`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ENROLL_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: WORKER_NAME }),
    signal: AbortSignal.timeout(10_000),
  }).catch((e: Error) => die(`enrolling at ${HUB_URL} failed: ${e.message}`));
  if (!res.ok) die(`enrolling at ${HUB_URL} failed: HTTP ${res.status} ${await res.text()}`);
  const { key } = (await res.json()) as { key: string };
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(KEY_FILE, key + '\n', { mode: 0o600 });
  console.log(`worker ${WORKER_NAME} enrolled; key saved in ${KEY_FILE}`);
  return key;
}

//========== MAIN ==========
if (!HUB_URL) die('HUB_URL is required');
if (!WORKER_KEY && ENROLL_TOKEN) WORKER_KEY = await enroll();
if (!WORKER_KEY) die('WORKER_KEY or ENROLL_TOKEN is required (npm run key -- worker <name>, or the hub\'s ENROLL_TOKEN)');
if (!Number.isInteger(SLOTS) || SLOTS < 1) die('SLOTS must be a positive integer');

// A stopped worker's leases expire and the hub re-queues its jobs; its browsers and Xvfb must not outlive it.
const stop = () => void closeAll().finally(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

await startExitChecks(EXIT_IP_URL, EXIT_CHECK_MS, EXIT_IP_TIMEOUT_MS, (m) => console.log(new Date().toISOString(), m));
console.log(`worker ${WORKER_NAME} ready (slots=${SLOTS}, hub=${HUB_URL})`);
await runLoop({ hubUrl: HUB_URL, key: WORKER_KEY, name: WORKER_NAME, slots: SLOTS, pollMs: POLL_MS, allowHosts: parseAllowHosts(), version: VERSION, sha: gitSha() });
