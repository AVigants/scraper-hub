// D1 (r1/r2/r3): the scoped uncaughtException guard. A spawn failure while a launch is in flight rejects that launch; every
// other uncaught error (non-spawn, or a spawn error with no launch in flight) must still kill the worker with exit 1.
// Part 1 drives real hub + worker; part 2 runs tiny child scripts that load the worker's browsers module from dist/ (white-box: openTab).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stack, bspec, sleep, alive, tmp, ROOT } from './harness.mjs';

const mkExe = (name, body, mode = 0o755) => { const f = join(tmp(), name); writeFileSync(f, body); chmodSync(f, mode); return f; };

// ---- part 1: black-box, more spawn-failure variants than r2, concurrency and timing
const variants = {
  'shebang to a directory (EACCES)': () => mkExe('dirinterp.sh', '#!/usr/bin\necho hi\n'),
  'shebang to a file without x (EACCES)': () => { const i = mkExe('interp', 'x', 0o644); return mkExe('noxinterp.sh', `#!${i}\necho\n`); },
  'symlink to a directory': () => { const l = join(tmp(), 'lnk'); symlinkSync('/usr/bin', l); return l; },
  'executable directory with spaces in its path': () => { const d = join(tmp(), 'a b c'); mkdirSync(d); return d; },
};
for (const [label, mk] of Object.entries(variants)) {
  test(`CHROME_PATH ${label}: worker_error, worker alive, still alive 2 s later`, { timeout: 13000 }, async (t) => {
    const S = await stack(t, { workerEnv: { CHROME_PATH: mk() } });
    const t0 = Date.now();
    const j = await S.api.run(bspec(S.u('/static')), 40000);
    assert.equal(j.status, 'failed');
    assert.equal(j.attempts[0].outcome, 'worker_error');
    assert.ok(Date.now() - t0 < 15000, `a launch that cannot spawn must fail fast, took ${Date.now() - t0} ms`);
    assert.ok(alive(S.worker.pid), S.worker.out().slice(0, 300));
    await sleep(2000);
    assert.ok(alive(S.worker.pid), 'worker died after the job: ' + S.worker.out().slice(0, 300));
    const j2 = await S.api.run(bspec(S.u('/static')), 40000);
    assert.equal(j2.attempts[0].outcome, 'worker_error', 'a second job on the same dead path fails the same way');
    assert.ok(alive(S.worker.pid));
  });
}

test('CHROME_PATH directory: the worker is still alive 30 s later (chrome-launcher polls ~25 s after a failed spawn; its late rejection must not crash it)', { timeout: 97000 }, async (t) => {
  const S = await stack(t, { workerEnv: { CHROME_PATH: '/usr/bin' } });
  const j = await S.api.run(bspec(S.u('/static')), 10000);
  assert.equal(j.attempts[0].outcome, 'worker_error');
  await sleep(30000);
  assert.ok(alive(S.worker.pid), S.worker.out().slice(0, 300));
  assert.equal((await S.api.run(bspec(S.u('/static')), 10000)).attempts[0].outcome, 'worker_error');
});

test('CHROME_PATH directory, SLOTS=4: 4 concurrent headless + headful jobs all worker_error, one worker, no crash', { timeout: 17000 }, async (t) => {
  const S = await stack(t, { slots: 4, workerEnv: { CHROME_PATH: '/usr/bin', DISPLAY: ':77' } });
  const subs = [];
  for (let i = 0; i < 6; i++) subs.push(S.api.submit(bspec(S.u('/static'), { browser: { headless: i % 2 === 0 } })));
  const ids = (await Promise.all(subs)).map((r) => r.json.id);
  const js = await Promise.all(ids.map((id) => S.api.until(id, ['failed', 'done', 'cancelled'], 60000)));
  for (const j of js) { assert.equal(j.status, 'failed'); assert.equal(j.attempts[0].outcome, 'worker_error'); }
  assert.ok(alive(S.worker.pid), S.worker.out().slice(0, 400));
  await sleep(3000);
  assert.ok(alive(S.worker.pid));
  assert.equal(S.worker.xvfb().length <= 1, true, 'at most one Xvfb');
});

test('a worker with a dead CHROME_PATH still runs http jobs (the guard does not break the rest)', { timeout: 7000 }, async (t) => {
  const S = await stack(t, { workerEnv: { CHROME_PATH: '/usr/bin' } });
  const bad = await S.api.run(bspec(S.u('/static')), 40000);
  assert.equal(bad.attempts[0].outcome, 'worker_error');
  const ok = await S.api.run({ url: S.u('/static'), engine: 'http', retry: { count: 0 }, pacing: { gap_ms: [0, 0] } }, 20000);
  assert.equal(ok.status, 'done');
});

// ---- part 2: guard scope, in a child process
const browsersUrl = () => pathToFileURL(join(ROOT, 'dist/src/worker/browsers.js')).href;
function runChild(t, code, env = {}, ms = 25000) {
  const f = join(tmp(), 'child.mjs');
  writeFileSync(f, code.replaceAll('__BROWSERS__', browsersUrl()));
  const c = spawn('node', [f], { env: { ...process.env, TMPDIR: tmp(), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  c.stdout.on('data', (d) => (out += d)); c.stderr.on('data', (d) => (out += d));
  t.after(() => { try { process.kill(c.pid, 'SIGKILL'); } catch {} });
  const done = new Promise((r) => c.on('exit', (code, sig) => r({ code, sig, out })));
  const timer = new Promise((r) => setTimeout(() => r({ code: 'HUNG', sig: null, out }), ms).unref());
  return Promise.race([done, timer]);
}
// a "Chromium" that stays up and writes its pid, so a launch is in flight for a while
function slowBrowser() {
  const dir = tmp();
  const pidf = join(dir, 'pid');
  return { path: mkExe('slowchrome.sh', `#!/bin/sh\necho $$ > ${pidf}\nexec sleep 20\n`), pidf, reap: () => { try { process.kill(Number(readFileSync(pidf, 'utf8')), 'SIGKILL'); } catch {} } };
}

test('guard scope: a spawn error with NO launch in flight still exits 1', { timeout: 3000 }, async (t) => {
  const r = await runChild(t, `import(${JSON.stringify('__BROWSERS__')}).then(() => { setTimeout(() => { import('node:child_process').then((cp) => cp.spawn('/nonexistent/x-qa')); }, 200); setTimeout(() => console.log('STILL-ALIVE'), 3000); });`);
  assert.equal(r.code, 1, r.out);
  assert.doesNotMatch(r.out, /STILL-ALIVE/);
  assert.match(r.out, /ENOENT/);
});

test('guard scope: a non-spawn uncaught error while a launch is in flight still exits 1', { timeout: 6000 }, async (t) => {
  const sb = slowBrowser();
  t.after(sb.reap);
  const r = await runChild(t, `const b = await import(${JSON.stringify('__BROWSERS__')});
b.openTab({ exit: { name: 'direct' }, url: null }, true, { userAgent: null, cookies: [] }).then(() => console.log('LAUNCHED'), (e) => console.log('REJECTED ' + e.message));
setTimeout(() => { throw new Error('QA-BOOM'); }, 1500);
setTimeout(() => console.log('STILL-ALIVE'), 6000);`, { CHROME_PATH: sb.path });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /QA-BOOM/);
  assert.doesNotMatch(r.out, /STILL-ALIVE|REJECTED/);
});

test('guard scope: an error that only says "spawn" in its message (no syscall) while a launch is in flight still exits 1', { timeout: 6000 }, async (t) => {
  const sb = slowBrowser();
  t.after(sb.reap);
  const r = await runChild(t, `const b = await import(${JSON.stringify('__BROWSERS__')});
b.openTab({ exit: { name: 'direct' }, url: null }, true, { userAgent: null, cookies: [] }).then(() => console.log('LAUNCHED'), (e) => console.log('REJECTED ' + e.message));
setTimeout(() => { throw new Error('spawn ENOENT fake'); }, 1500);
setTimeout(() => console.log('STILL-ALIVE'), 6000);`, { CHROME_PATH: sb.path });
  assert.equal(r.code, 1, r.out);
  assert.doesNotMatch(r.out, /STILL-ALIVE|REJECTED/);
});

test('guard scope: an EAGAIN/other-syscall error in flight (syscall "read") still exits 1', { timeout: 6000 }, async (t) => {
  const sb = slowBrowser();
  t.after(sb.reap);
  const r = await runChild(t, `const b = await import(${JSON.stringify('__BROWSERS__')});
b.openTab({ exit: { name: 'direct' }, url: null }, true, { userAgent: null, cookies: [] }).then(() => console.log('LAUNCHED'), (e) => console.log('REJECTED ' + e.message));
setTimeout(() => { const e = new Error('read ECONNRESET'); e.syscall = 'read'; e.code = 'ECONNRESET'; throw e; }, 1500);
setTimeout(() => console.log('STILL-ALIVE'), 6000);`, { CHROME_PATH: sb.path });
  assert.equal(r.code, 1, r.out);
  assert.doesNotMatch(r.out, /STILL-ALIVE|REJECTED/);
});

test('guard scope: a thrown non-Error (string / null / undefined) with no launch in flight exits non-zero', { timeout: 3000 }, async (t) => {
  for (const v of ["'str'", 'null', 'undefined']) {
    const r = await runChild(t, `import(${JSON.stringify('__BROWSERS__')}).then(() => { setTimeout(() => { throw ${v}; }, 200); setTimeout(() => console.log('STILL-ALIVE'), 3000); });`);
    assert.notEqual(r.code, 0, `${v}: ${r.out}`);
    assert.doesNotMatch(r.out, /STILL-ALIVE/, v);
  }
});

test('guard scope: a non-Error thrown WHILE a launch is in flight exits non-zero (null would crash the filter itself)', { timeout: 11000 }, async (t) => {
  for (const v of ["'str'", 'null']) {
    const sb = slowBrowser();
    t.after(sb.reap);
    const r = await runChild(t, `const b = await import(${JSON.stringify('__BROWSERS__')});
b.openTab({ exit: { name: 'direct' }, url: null }, true, { userAgent: null, cookies: [] }).then(() => console.log('LAUNCHED'), (e) => console.log('REJECTED ' + e.message));
setTimeout(() => { throw ${v}; }, 1500);
setTimeout(() => console.log('STILL-ALIVE'), 6000);`, { CHROME_PATH: sb.path });
    assert.notEqual(r.code, 0, `${v}: ${r.out}`);
    assert.doesNotMatch(r.out, /STILL-ALIVE|REJECTED/, v);
  }
});

test('guard scope: waiters are cleaned up — after a failed launch a later spawn error with no launch in flight exits 1', { timeout: 3000 }, async (t) => {
  const r = await runChild(t, `const b = await import(${JSON.stringify('__BROWSERS__')});
const cp = await import('node:child_process');
await b.openTab({ exit: { name: 'direct' }, url: null }, true, { userAgent: null, cookies: [] }).then(() => console.log('LAUNCHED'), (e) => console.log('REJECTED ' + e.message.slice(0, 60)));
await new Promise((r) => setTimeout(r, 500));
cp.spawn('/nonexistent/x-qa');
setTimeout(() => console.log('STILL-ALIVE'), 4000);`, { CHROME_PATH: '/usr/bin' });
  assert.match(r.out, /REJECTED cannot launch the browser/);
  assert.equal(r.code, 1, r.out);
  assert.doesNotMatch(r.out, /STILL-ALIVE/);
});

test('guard scope: the intended case — a spawn error during a launch rejects that launch and the process lives on', { timeout: 13000 }, async (t) => {
  const sb = slowBrowser();
  t.after(sb.reap);
  const r = await runChild(t, `const b = await import(${JSON.stringify('__BROWSERS__')});
b.openTab({ exit: { name: 'direct' }, url: null }, true, { userAgent: null, cookies: [] }).then(() => console.log('LAUNCHED'), (e) => console.log('REJECTED ' + e.message.slice(0, 80)));
setTimeout(() => { const e = new Error('spawn /fake ENOENT'); e.syscall = 'spawn /fake'; e.code = 'ENOENT'; throw e; }, 1500);
setTimeout(() => { console.log('STILL-ALIVE'); process.exit(0); }, 4000);`, { CHROME_PATH: sb.path });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /REJECTED cannot launch the browser/);
  assert.match(r.out, /STILL-ALIVE/);
});
