import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/api.js';
import { rmDir, tempDir, type Hub } from './helpers/hub.js';

const dir = tempDir();
const hubs: Hub[] = [];
after(async () => {
  await Promise.all(hubs.map((h) => h.stop()));
  rmDir(dir);
});

test('AC-02.12 worker_error: re-queued for free, at most 3 times per job, then failed', async () => {
  const c = await setup(dir, { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '200' });
  hubs.push(c.hub);
  const { id } = await (await c.submit({ url: 'http://127.0.0.1/p?n=1', engine: 'browser', retry: { count: 0 }, pacing: { gap_ms: [0, 0] } })).json();
  const crash = async () => {
    const att = (await c.claim(1, ['browser', 'headful'])).jobs[0];
    assert.equal(att.job.id, id);
    const res = await c.result(att.attempt_id, { outcome: 'worker_error', http_status: null, final_url: null, error: 'Target closed', html: undefined });
    assert.deepEqual(res, { applied: true });
    return (await (await c.get(id)).json());
  };
  for (let i = 1; i <= 3; i++) {
    const job = await crash();
    assert.equal(job.status, 'queued', `crash ${i}`);
    assert.equal(job.result, null);
    assert.equal(job.attempts.length, i);
    assert.equal(job.attempts[i - 1].outcome, 'worker_error');
  }
  const last = await crash();
  assert.equal(last.status, 'failed');
  assert.equal(last.error.class, 'worker_error');
  assert.equal(last.result.outcome, 'worker_error');
  assert.equal(last.attempts.length, 4);
  assert.deepEqual((await c.claim(1, ['browser', 'headful'])).jobs, []);
});
