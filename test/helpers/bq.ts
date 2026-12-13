import { createHash, createVerify, generateKeyPairSync } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sleep } from './api.js';

// A fake BigQuery (ported from Ducky's e2e test): token endpoint, datasets, tables, insertAll. Local, port 0, never Google.
export type Down = '500' | 'hang' | null;
export type Row = { insertId: string; json: Record<string, any> };
export type FakeBq = ReturnType<typeof startFakeBq> extends Promise<infer T> ? T : never;

export async function startFakeBq(dir: string) {
  const sockets = new Set<Socket>();
  const valid = new Set<string>();
  const tableDefs = new Map<string, any>();
  const inserted: Record<string, Row[]> = { attempts: [], jobs: [], fleet: [] };
  const insertCalls: { table: string; ids: string[] }[] = []; // every insertAll the fake accepted
  const requests: { method: string; path: string; body: any }[] = [];
  const tokenCalls: { kind: 'sa' | 'adc'; ok: boolean; iss?: string }[] = [];
  const hung: { at: number; closedAfter?: number }[] = [];
  const state = { down: null as Down, downOnly: null as RegExp | null, rejectIndex: null as number | null, datasetsCreated: 0, tablesCreated: 0, issued: [] as string[] };
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const SA = { type: 'service_account', client_email: 'hub@fake.iam.test', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), token_uri: '' };
  const ADC = { type: 'authorized_user', client_id: 'cid-fake', client_secret: 'secret-fake-1234', refresh_token: 'refresh-fake-5678' };

  const send = (res: ServerResponse, status: number, body: unknown = {}) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const path = req.url!;
      if (path === '/token') return token(raw, res);
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ method: req.method!, path, body });
      if (state.down && (!state.downOnly || state.downOnly.test(path))) {
        if (state.down === '500') return send(res, 500, { error: { message: 'backend down' } });
        const h: (typeof hung)[number] = { at: Date.now() };
        hung.push(h);
        req.socket.once('close', () => (h.closedAfter ??= Date.now() - h.at));
        return; // never answered
      }
      if (!valid.has((req.headers.authorization ?? '').replace('Bearer ', ''))) return send(res, 401, { error: { message: 'invalid credentials' } });
      let m: RegExpMatchArray | null;
      if (path.match(/^\/projects\/[^/]+\/datasets$/)) {
        if (state.datasetsCreated) return send(res, 409, { error: { message: 'exists' } });
        state.datasetsCreated++;
        return send(res, 200);
      }
      if ((m = path.match(/^\/projects\/[^/]+\/datasets\/[^/]+\/tables$/))) {
        const name = body.tableReference.tableId as string;
        if (tableDefs.has(name)) return send(res, 409, { error: { message: 'exists' } });
        tableDefs.set(name, body);
        state.tablesCreated++;
        return send(res, 200);
      }
      if ((m = path.match(/^\/projects\/[^/]+\/datasets\/[^/]+\/tables\/(\w+)\/insertAll$/))) {
        const table = m[1];
        if (!tableDefs.has(table)) return send(res, 404, { error: { message: `Not found: Table ${table}` } });
        const rows = body.rows as Row[];
        const bad = state.rejectIndex !== null && rows.length > state.rejectIndex ? state.rejectIndex : null;
        if (bad !== null) state.rejectIndex = null;
        insertCalls.push({ table, ids: rows.map((r) => r.insertId) });
        rows.forEach((r, i) => i !== bad && inserted[table].push(r));
        return send(res, 200, bad === null ? {} : { insertErrors: [{ index: bad, errors: [{ reason: 'invalid', message: 'bad row: field x is not valid' }] }] });
      }
      send(res, 404, { error: { message: 'unknown path' } });
    });
  });
  server.on('connection', (s) => (sockets.add(s), s.once('close', () => sockets.delete(s))));

  // The OAuth endpoint: checks a service account's JWT signature and an authorized_user's refresh token; hands out tok-1, tok-2 …
  function token(raw: string, res: ServerResponse) {
    const f = new URLSearchParams(raw);
    let call: (typeof tokenCalls)[number];
    if (f.get('grant_type') === 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
      const [h, c, sig] = (f.get('assertion') ?? '').split('.');
      const claim = JSON.parse(Buffer.from(c ?? '', 'base64url').toString() || '{}');
      const okSig = !!sig && createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(sig, 'base64url'));
      call = { kind: 'sa', ok: okSig && claim.iss === SA.client_email && /bigquery/.test(claim.scope), iss: claim.iss };
    } else call = { kind: 'adc', ok: f.get('grant_type') === 'refresh_token' && f.get('client_id') === ADC.client_id && f.get('client_secret') === ADC.client_secret && f.get('refresh_token') === ADC.refresh_token };
    tokenCalls.push(call);
    if (!call.ok) return send(res, 400, { error: 'invalid_grant' });
    const t = `tok-${state.issued.length + 1}-${createHash('sha1').update(String(Math.random())).digest('hex').slice(0, 8)}`;
    state.issued.push(t);
    valid.add(t);
    send(res, 200, { access_token: t, expires_in: 3600, token_type: 'Bearer' });
  }

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mkdirSync(dir, { recursive: true });
  const saFile = join(dir, 'sa.json');
  const adcFile = join(dir, 'adc.json');
  writeFileSync(saFile, JSON.stringify({ ...SA, token_uri: `${base}/token` }));
  writeFileSync(adcFile, JSON.stringify(ADC));
  // HOME with gcloud's default ADC path (a hub with no GOOGLE_APPLICATION_CREDENTIALS reads it)
  const home = join(dir, 'home');
  mkdirSync(join(home, '.config/gcloud'), { recursive: true });
  writeFileSync(join(home, '.config/gcloud/application_default_credentials.json'), JSON.stringify(ADC));

  return {
    api: base,
    tokenUrl: `${base}/token`,
    saFile,
    adcFile,
    home,
    secrets: { privateKey: SA.private_key, ...ADC },
    state,
    requests,
    insertCalls,
    tokenCalls,
    hung,
    inserted,
    tableDefs,
    rows: (table: string) => inserted[table].map((r) => r.json),
    // The fake fails (or hangs) every request whose path matches `only` (default: all); null = healthy. Recovering drops the hung requests.
    set(down: Down, only: RegExp | null = null) {
      state.down = down;
      state.downOnly = only;
      if (!down) for (const s of sockets) s.destroy();
    },
    expireTokens: () => valid.clear(),
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

// Polls until `pred` holds; fails at `ms`, and at once when `dead()` names a process that is gone.
export async function until<T>(what: string, pred: () => T | undefined | false | Promise<T | undefined | false>, ms: number, dead?: () => string | null | undefined): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    const d = dead?.();
    if (d) throw new Error(`${d}\nwhile waiting for ${what}`);
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(25);
  }
}

// The hub's SQLite file, read while the hub runs (WAL).
export function outbox(dataDir: string) {
  const db = new DatabaseSync(join(dataDir, 'hub.db'), { readOnly: true });
  try {
    return db.prepare('SELECT id, tbl, row, sent_at, failed, error, created_at FROM outbox ORDER BY id').all() as { id: number; tbl: string; row: string; sent_at: string | null; failed: number; error: string | null; created_at: string }[];
  } finally {
    db.close();
  }
}
