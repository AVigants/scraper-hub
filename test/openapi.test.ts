import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { CONTRACT_VERSION, JobSpec } from '../src/contract/index.js';
import { setup } from './helpers/api.js';
import { checkDefaults } from './helpers/mcp.js';
import { rmDir, tempDir, type Hub } from './helpers/hub.js';

const dir = tempDir();
const hubs: Hub[] = [];
after(async () => {
  await Promise.all(hubs.map((h) => h.stop()));
  rmDir(dir);
});

// Every route of blueprint "API".
const ROUTES: Record<string, 'client' | 'worker' | 'ops'> = {
  'post /v1/jobs': 'client',
  'get /v1/jobs/{id}': 'client',
  'delete /v1/jobs/{id}': 'client',
  'get /v1/batches/{id}': 'client',
  'delete /v1/batches/{id}': 'client',
  'get /v1/hosts/{site}': 'ops',
  'put /v1/hosts/{site}': 'ops',
  'delete /v1/hosts/{site}': 'ops',
  'get /v1/fleet': 'ops',
  'post /mcp': 'client',
  'post /v1/worker/enroll': 'worker',
  'post /v1/worker/claim': 'worker',
  'post /v1/worker/lease': 'worker',
  'post /v1/worker/result': 'worker',
  'get /v1/health': 'ops',
  'get /v1/whoami': 'ops',
};

test('AC-09.6 OpenAPI 3: every route has tags, security, schemas for request and responses; /docs renders; AC-09.8 versions = CONTRACT_VERSION', { timeout: 60_000 }, async () => {
  const c = await setup(dir, { SSRF_ALLOW_HOSTS: '127.0.0.1' });
  hubs.push(c.hub);
  const ui = await fetch(c.hub.url + '/docs');
  assert.equal(ui.status, 200);
  assert.match(await ui.text(), /swagger/i);
  const doc = await (await fetch(c.hub.url + '/docs-json')).json();

  assert.match(doc.openapi, /^3\./);
  assert.equal(doc.info.version, CONTRACT_VERSION);
  assert.equal((await (await fetch(c.hub.url + '/v1/health')).json()).version, CONTRACT_VERSION);
  assert.deepEqual(Object.keys(doc.components.securitySchemes).sort(), ['clientKey', 'enrollToken', 'workerKey']);
  assert.deepEqual(doc.tags.map((t: { name: string }) => t.name).sort(), ['client', 'ops', 'worker']);

  const found = Object.entries(doc.paths).flatMap(([p, item]) => Object.keys(item as object).map((m) => `${m} ${p}`));
  assert.deepEqual([...found].sort(), Object.keys(ROUTES).sort(), 'no route missing, none undocumented (the exam pages and /mcp GET/DELETE are not part of the API)');

  for (const [route, tag] of Object.entries(ROUTES)) {
    const [method, path] = route.split(' ');
    const op = doc.paths[path][method];
    assert.deepEqual(op.tags, [tag], route);
    assert.ok(op.summary, route);
    const schemes = op.security.flatMap((s: object) => Object.keys(s));
    if (route === 'get /v1/health') assert.deepEqual(schemes, [], 'health is open');
    else assert.equal(schemes.length, 1, route);
    if (route === 'post /v1/worker/enroll') assert.deepEqual(schemes, ['enrollToken']);
    else if (tag === 'worker') assert.deepEqual(schemes, ['workerKey']);
    else if (route !== 'get /v1/health') assert.deepEqual(schemes, ['clientKey'], route);
    for (const [status, r] of Object.entries(op.responses as Record<string, { content?: Record<string, { schema: object }> }>)) assert.ok(r.content?.['application/json'].schema, `${route} ${status} has a schema`);
    if (['post', 'put'].includes(method)) assert.ok(op.requestBody.content['application/json'].schema, `${route} has a request schema`);
  }

  // examples: a job spec, a batch and a result
  const submit = doc.paths['/v1/jobs'].post;
  assert.ok(submit.requestBody.content['application/json'].examples.job.value.url);
  assert.ok(submit.requestBody.content['application/json'].examples.batch.value.jobs.length);
  assert.ok(submit.responses['202'].content['application/json'].examples.batch.value.batch_id);
  assert.equal(doc.paths['/v1/jobs/{id}'].get.responses['200'].content['application/json'].examples.done.value.result.outcome, 'ok');
  // the query parameters
  assert.deepEqual(doc.paths['/v1/batches/{id}'].get.parameters.map((p: { name: string }) => p.name), ['id', 'results', 'status', 'after', 'limit']);
  assert.ok(doc.paths['/v1/jobs/{id}'].get.parameters.some((p: { name: string }) => p.name === 'wait'));
});

test('AC-09.7 one source: the job spec defaults in the OpenAPI request schema are the contract\'s own', { timeout: 60_000 }, async () => {
  const c = await setup(tempDir(), {});
  hubs.push(c.hub);
  const doc = await (await fetch(c.hub.url + '/docs-json')).json();
  const spec = doc.paths['/v1/jobs'].post.requestBody.content['application/json'].schema.anyOf[0];
  const parsed = JobSpec.parse({ url: 'http://x', engine: 'http' }) as Record<string, any>;
  assert.ok(checkDefaults(spec, parsed) >= 15);
  assert.equal(spec.properties.wait.properties.timeout_ms.maximum, 120_000);
});
