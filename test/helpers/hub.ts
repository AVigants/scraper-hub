import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '../../..');
const HUB_MAIN = join(ROOT, 'dist/src/hub/main.js');
const KEY_CLI = join(ROOT, 'dist/src/hub/key-cli.js');
const WORKER_MAIN = join(ROOT, 'dist/src/worker/main.js');

export type Hub = { url: string; pid: number; dataDir: string; out: () => string; stop: () => Promise<void> };

export const tempDir = () => mkdtempSync(join(tmpdir(), 'shub-'));
export const rmDir = (d: string) => rmSync(d, { recursive: true, force: true });

// Parent PORT/BIND/DATA_DIR never leak in; the hub gets port 0 and its own DATA_DIR unless told otherwise.
// EXAM_OFF: labels are what a worker declares, no exams (slice 06 tests set it back). MAX_PARALLEL / BENCH_MS: tests that are not about pacing or benches run many jobs of one fixture site at once and block it
// again and again; the ones that are (test/exits.test.ts) set them back (slice 05).
const childEnv = (dataDir: string, extra: Record<string, string> = {}) => {
  const env: Record<string, string | undefined> = { ...process.env, MAX_PARALLEL: '100000', BENCH_MS: '1', EXAM_OFF: '1', PORT: '0', DATA_DIR: dataDir, ...extra };
  delete env.BIND;
  if (extra.BIND) env.BIND = extra.BIND;
  // Never the parent's BigQuery or Google credentials: a hub talks to BigQuery only when the test points it at a fake (slice 08).
  for (const k of Object.keys(env)) if (/^(BQ_|FLEET_EVERY_MS$|GOOGLE_APPLICATION_CREDENTIALS$)/.test(k) && !(k in extra)) delete env[k];
  return env;
};

export async function startHub(dataDir: string, extra: Record<string, string> = {}): Promise<Hub> {
  const child: ChildProcess = spawn('node', [HUB_MAIN], { env: childEnv(dataDir, extra), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('hub did not start:\n' + out)), 20_000);
    const onData = (d: Buffer) => {
      out += d;
      const m = out.match(/listening on (http:\/\/\S+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    child.on('exit', () => reject(new Error('hub exited early:\n' + out)));
  });
  return {
    url,
    pid: child.pid!,
    dataDir,
    out: () => out,
    stop: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.removeAllListeners('exit');
        child.once('exit', () => resolve());
        process.kill(child.pid!, 'SIGTERM');
      }),
  };
}

export function key(dataDir: string, ...args: string[]) {
  // the CLI opens the hub's database with no busy timeout: while a running hub writes (a re-exam, a result) it can fail with "database is locked", so a failed run is tried again
  let r = spawnSync('node', [KEY_CLI, ...args], { env: childEnv(dataDir), encoding: 'utf8' });
  for (let i = 0; i < 20 && r.status !== 0 && /locked|busy/i.test(r.stderr); i++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    r = spawnSync('node', [KEY_CLI, ...args], { env: childEnv(dataDir), encoding: 'utf8' });
  }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, key: r.stdout.match(/sh[kw]_\S+/)?.[0] };
}

// exited(): how the worker ended when the test did not stop it itself (null while it runs or after Worker.kill)
export type Worker = { pid: number; kill: (signal?: NodeJS.Signals) => Promise<void>; exited: () => string | null };

// A real worker process. Parent WORKER_* env never leaks in; POLL_MS is short so tests are quick.
export async function startWorker(hubUrl: string, workerKey: string, extra: Record<string, string> = {}): Promise<Worker> {
  const env: Record<string, string | undefined> = { ...process.env, HUB_URL: hubUrl, WORKER_KEY: workerKey, WORKER_NAME: 'w', SLOTS: '1', POLL_MS: '100', EXIT_IP_URL: 'http://127.0.0.1:1/', ...extra }; // EXIT_IP_URL: a closed port, never the internet; the worker's exit has no known IP unless a test says so
  delete env.SSRF_ALLOW_HOSTS;
  if (extra.SSRF_ALLOW_HOSTS) env.SSRF_ALLOW_HOSTS = extra.SSRF_ALLOW_HOSTS;
  const child = spawn('node', [WORKER_MAIN], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker did not start:\n' + out)), 10_000);
    const onData = (d: Buffer) => {
      out += d;
      if (out.includes('ready')) (clearTimeout(timer), resolve());
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    child.on('exit', () => reject(new Error('worker exited early:\n' + out)));
  });
  child.removeAllListeners('exit');
  let stopped = false;
  return {
    pid: child.pid!,
    exited: () => (!stopped && (child.exitCode !== null || child.signalCode !== null) ? `worker ${child.pid} exited (code ${child.exitCode}, signal ${child.signalCode}); last output:\n${out.slice(-600)}` : null),
    kill: (signal = 'SIGTERM') =>
      new Promise((resolve) => {
        stopped = true;
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once('exit', () => resolve());
        const force = setTimeout(() => child.kill('SIGKILL'), 20_000); // a worker that ignores SIGTERM must not hang the test file
        child.once('exit', () => clearTimeout(force));
        process.kill(child.pid!, signal);
      }),
  };
}
