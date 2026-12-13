import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const BROWSERS = join(import.meta.dirname, '../src/worker/browsers.js');
const probe = (rejection: string) =>
  spawnSync('node', ['--input-type=module', '-e', `import ${JSON.stringify(BROWSERS)}; ${rejection}; setTimeout(() => console.log('alive'), 300)`], { encoding: 'utf8' });

test('a stray rejection raised inside puppeteer-real-browser (async targetcreated) does not kill the worker; any other one still does', () => {
  const prb = probe(`Promise.reject(Object.assign(new Error('Target closed'), { stack: 'TargetCloseError: Target closed\\n    at /x/node_modules/puppeteer-real-browser/lib/cjs/index.js:92:30' }))`);
  assert.match(prb.stdout, /alive/, prb.stderr);
  assert.equal(prb.status, 0);
  const other = probe(`Promise.reject(new Error('a real bug'))`);
  assert.doesNotMatch(other.stdout, /alive/);
  assert.notEqual(other.status, 0);
});
