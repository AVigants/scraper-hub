import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup } from './helpers/api.js';
import { addWorker, fleetWhen } from './helpers/fleet.js';
import { rmDir, tempDir, type Hub, type Worker } from './helpers/hub.js';

// AC-07.10, opt-in: LIVE=1 on Arthur's go with the Mullvad split tunnel up (10.64.0.1 reachable). Not part of any normal run: no internet in tests.
// Exits: the first two socks5 lines of LIVE_EXITS_FILE (default ../serp-api/input/proxies.txt, written by scripts/mullvad-pool.js) + direct.
const LIVE = process.env.LIVE === '1';
const dirs: string[] = [];
let hub: Hub | undefined;
let worker: Worker | undefined;
after(async () => {
  await worker?.kill('SIGTERM');
  await hub?.stop();
  dirs.forEach(rmDir);
});

test('AC-07.10 LIVE: 2 Mullvad exits + direct, 30 jobs to a public IP echo → 3 distinct IPs, all ok', { skip: !LIVE && 'LIVE=1 only (Arthur\'s go)', timeout: 180_000 }, async () => {
  const source = process.env.LIVE_EXITS_FILE ?? join(import.meta.dirname, '../../../serp-api/input/proxies.txt');
  const socks = readFileSync(source, 'utf8').split('\n').map((l) => l.trim()).filter((l) => /^socks5:/.test(l));
  assert.ok(socks.length >= 2, `${source} needs 2 socks5 Mullvad lines`);
  const dir = tempDir();
  dirs.push(dir);
  const file = join(dir, 'exits.txt');
  writeFileSync(file, ['direct', ...socks.slice(0, 2)].join('\n') + '\n');
  const c = await setup(tempDir(), {});
  hub = c.hub;
  dirs.push(c.hub.dataDir);
  worker = await addWorker(c, 'live', 'https://1.1.1.1/cdn-cgi/trace', { EXITS_FILE: file, SLOTS: '3', EXIT_IP_TIMEOUT_MS: '10000' });
  await fleetWhen(c, (f) => f.workers.find((w: any) => w.name === 'live')?.exits.filter((e: any) => e.public_ip && !e.down).length === 3, 30_000, () => worker!.exited());
  const ids = await Promise.all(
    Array.from({ length: 30 }, async (_, i) => ((await (await c.submit({ engine: 'http', url: `https://1.1.1.1/cdn-cgi/trace?n=${i}`, retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, max_age_s: 0 })).json()) as { id: string }).id),
  );
  const jobs = await Promise.all(ids.map((id) => c.wait(id, 120_000)));
  assert.ok(jobs.every((j) => j.status === 'done'), JSON.stringify(jobs.map((j) => j.status)));
  const ips = new Set(jobs.map((j) => /^ip=(\S+)/m.exec(j.result.html)?.[1]));
  assert.equal(ips.size, 3, [...ips].join());
});
