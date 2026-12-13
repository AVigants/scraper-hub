import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '../../..');
const HUB_MAIN = join(ROOT, 'dist/src/hub/main.js');
const KEY_CLI = join(ROOT, 'dist/src/hub/key-cli.js');

export type Hub = { url: string; pid: number; dataDir: string; stop: () => Promise<void> };

export const tempDir = () => mkdtempSync(join(tmpdir(), 'shub-'));
export const rmDir = (d: string) => rmSync(d, { recursive: true, force: true });

// Parent PORT/BIND/DATA_DIR never leak in; the hub gets port 0 and its own DATA_DIR unless told otherwise.
const childEnv = (dataDir: string, extra: Record<string, string> = {}) => {
  const env: Record<string, string | undefined> = { ...process.env, PORT: '0', DATA_DIR: dataDir, ...extra };
  delete env.BIND;
  if (extra.BIND) env.BIND = extra.BIND;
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
  const r = spawnSync('node', [KEY_CLI, ...args], { env: childEnv(dataDir), encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, key: r.stdout.match(/shk_\S+/)?.[0] };
}
