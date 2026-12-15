// AC-09.6 (offline structure; validity is checked by QA with an external validator through npx), AC-09.8.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, rest, stack } from './harness.mjs';

test.after(cleanup);

const ROUTES = [
  ['post', '/v1/jobs', 'clientKey', 'client'],
  ['get', '/v1/jobs/{id}', 'clientKey', 'client'],
  ['delete', '/v1/jobs/{id}', 'clientKey', 'client'],
  ['get', '/v1/batches/{id}', 'clientKey', 'client'],
  ['delete', '/v1/batches/{id}', 'clientKey', 'client'],
  ['get', '/v1/hosts/{site}', 'clientKey', 'ops'],
  ['put', '/v1/hosts/{site}', 'clientKey', 'ops'],
  ['delete', '/v1/hosts/{site}', 'clientKey', 'ops'],
  ['get', '/v1/fleet', 'clientKey', 'ops'],
  ['post', '/mcp', 'clientKey', 'client'],
  ['post', '/v1/worker/enroll', 'enrollToken', 'worker'],
  ['post', '/v1/worker/claim', 'workerKey', 'worker'],
  ['post', '/v1/worker/lease', 'workerKey', 'worker'],
  ['post', '/v1/worker/result', 'workerKey', 'worker'],
  ['get', '/v1/health', null, 'ops'],
  ['get', '/v1/whoami', 'clientKey', 'ops'],
];

test('AC-09.6 /docs-json: OpenAPI 3, every blueprint route with schemas + security + tags; examples; /docs renders', { timeout: 30_000 }, async (t) => {
  const s = await stack({ worker: false });
  t.after(() => s.stop());
  const r = await rest(s.url).get('/docs-json');
  assert.equal(r.status, 200);
  const d = r.json;
  assert.match(d.openapi, /^3\.[01]\./);
  assert.deepEqual(Object.keys(d.components.securitySchemes).sort(), ['clientKey', 'enrollToken', 'workerKey']);
  for (const v of Object.values(d.components.securitySchemes)) assert.deepEqual([v.type, v.scheme], ['http', 'bearer']);
  assert.deepEqual(d.tags.map((x) => x.name).sort(), ['client', 'ops', 'worker']);
  for (const [m, p, sec, tag] of ROUTES) {
    const op = d.paths[p]?.[m];
    assert.ok(op, `${m} ${p} missing`);
    assert.deepEqual(op.tags, [tag], `${m} ${p} tag`);
    if (sec) assert.deepEqual(op.security, [{ [sec]: [] }], `${m} ${p} security`);
    else assert.deepEqual(op.security ?? [], [], `${m} ${p} is open`);
    assert.ok(op.responses && Object.keys(op.responses).length, `${m} ${p} responses`);
    const ok = Object.entries(op.responses).filter(([c]) => /^2/.test(c));
    assert.ok(ok.length, `${m} ${p} has a 2xx`);
    for (const [c, resp] of ok) assert.ok(resp.content?.['application/json']?.schema, `${m} ${p} ${c} has a response schema`);
    if (['post', 'put'].includes(m) && p !== '/v1/jobs/{id}') assert.ok(op.requestBody?.content?.['application/json']?.schema, `${m} ${p} request schema`);
    if (sec) assert.ok(op.responses['401'], `${m} ${p} documents 401`);
  }
  // nothing undocumented under /v1 or /mcp that is not in the list
  const known = new Set(ROUTES.map(([m, p]) => `${m} ${p}`));
  for (const [p, item] of Object.entries(d.paths)) for (const m of Object.keys(item)) assert.ok(known.has(`${m} ${p}`), `undocumented ${m} ${p}`);
  // examples: job spec, batch, result
  const post = d.paths['/v1/jobs'].post;
  const ex = post.requestBody.content['application/json'].examples;
  assert.ok(ex.job && ex.batch, 'job spec + batch examples');
  const resEx = JSON.stringify(d.paths['/v1/jobs/{id}'].get.responses['200'].content['application/json'].examples ?? {});
  assert.match(resEx, /"outcome"/, 'a result example');
  assert.match(JSON.stringify(post.responses['202']), /tickets/, 'a batch response');
  // the request schema carries contract defaults
  const spec = JSON.stringify(post.requestBody.content['application/json'].schema);
  for (const needle of ['"default":"browser"', '86400', '120000']) assert.ok(spec.includes(needle), needle + ' in the job request schema');
  // /docs renders (swagger-ui html) and does not leak the exam routes
  const docs = await fetch(s.url + '/docs', { signal: AbortSignal.timeout(5000) });
  assert.equal(docs.status, 200);
  assert.match(await docs.text(), /swagger-ui/i);
  assert.ok(!Object.keys(d.paths).some((p) => p.startsWith('/exam')));
  // every $ref resolves
  const refs = [...JSON.stringify(d).matchAll(/"\$ref":"#\/([^"]+)"/g)].map((x) => x[1].split('/'));
  for (const ref of refs) { let o = d; for (const k of ref) o = o?.[k]; assert.ok(o, 'dangling $ref #/' + ref.join('/')); }
});

test('AC-09.8 health version equals OpenAPI info.version; /v1/health stays open', { timeout: 20_000 }, async (t) => {
  const s = await stack({ worker: false });
  t.after(() => s.stop());
  const h = (await rest(s.url).get('/v1/health')).json;
  const d = (await rest(s.url).get('/docs-json')).json;
  assert.equal(h.ok, true);
  assert.equal(d.info.version, h.version);
});
