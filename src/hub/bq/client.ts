//========== IMPORTS ==========
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { config } from '../config.js';
import { TABLES, type Tbl } from './schema.js';

//========== VARIABLES ==========
// Minimal BigQuery REST client (no SDK), ported from Ducky: an OAuth token from GOOGLE_APPLICATION_CREDENTIALS (service-account key) or
// the gcloud Application Default Credentials (authorized_user), then dataset / table create and streaming insertAll.
type Creds =
  | { type: 'service_account'; client_email: string; private_key: string; token_uri?: string }
  | { type: 'authorized_user'; client_id: string; client_secret: string; refresh_token: string };
export type Bq = NonNullable<ReturnType<typeof config>['bq']>;
export class BqError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

const SCOPE = 'https://www.googleapis.com/auth/bigquery';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
let CACHED: { token: string; until: number } | null = null;

//========== HELPER FUNCTIONS ==========
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64url');
const within = (cfg: Bq, abort?: AbortSignal) => (abort ? AbortSignal.any([AbortSignal.timeout(cfg.timeoutMs), abort]) : AbortSignal.timeout(cfg.timeoutMs));

async function token(cfg: Bq, abort?: AbortSignal): Promise<string> {
  if (CACHED && CACHED.until > Date.now() + 60_000) return CACHED.token;
  const path = process.env.GOOGLE_APPLICATION_CREDENTIALS || join(homedir(), '.config/gcloud/application_default_credentials.json');
  const c = JSON.parse(readFileSync(path, 'utf8')) as Creds;
  let url = cfg.tokenUrl || GOOGLE_TOKEN_URL;
  let body: URLSearchParams;
  if (c.type === 'service_account') {
    url = cfg.tokenUrl || c.token_uri || GOOGLE_TOKEN_URL;
    const now = Math.floor(Date.now() / 1000);
    const claim = `${b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64(JSON.stringify({ iss: c.client_email, scope: SCOPE, aud: url, iat: now, exp: now + 3600 }))}`;
    body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${claim}.${b64(createSign('RSA-SHA256').update(claim).sign(c.private_key))}` });
  } else body = new URLSearchParams({ grant_type: 'refresh_token', client_id: c.client_id, client_secret: c.client_secret, refresh_token: c.refresh_token });
  const res = await fetch(url, { method: 'POST', body, signal: within(cfg, abort) });
  const j = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string; error?: string };
  if (!j.access_token) throw new BqError(`Google auth: ${j.error_description ?? j.error ?? res.status}`, res.status);
  CACHED = { token: j.access_token, until: Date.now() + (j.expires_in ?? 3600) * 1000 };
  return j.access_token;
}

// A 401 means the cached token went stale (a laptop suspend does it): drop it, get a new one, send the request once more.
export async function call(cfg: Bq, method: string, path: string, body?: unknown, abort?: AbortSignal) {
  for (let again = false; ; again = true) {
    const res = await fetch(`${cfg.api}${path}`, {
      method,
      headers: { authorization: `Bearer ${await token(cfg, abort)}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: within(cfg, abort),
    });
    if (res.status === 401 && !again) {
      CACHED = null;
      await res.body?.cancel();
      continue;
    }
    const j = (await res.json().catch(() => ({}))) as { error?: { message: string }; insertErrors?: { index: number; errors: { message: string }[] }[] };
    return { status: res.status, body: j };
  }
}

//========== MAIN ==========
// Dataset and tables are created if missing; 409 (exists) is fine, so this is safe at every boot.
export async function ensureTables(cfg: Bq, abort?: AbortSignal) {
  const d = await call(cfg, 'POST', `/projects/${cfg.project}/datasets`, { datasetReference: { projectId: cfg.project, datasetId: cfg.dataset }, location: cfg.location }, abort);
  if (d.status >= 300 && d.status !== 409) throw new BqError(`BigQuery dataset: ${d.body.error?.message ?? d.status}`, d.status);
  for (const [name, t] of Object.entries(TABLES)) {
    const r = await call(
      cfg,
      'POST',
      `/projects/${cfg.project}/datasets/${cfg.dataset}/tables`,
      { tableReference: { projectId: cfg.project, datasetId: cfg.dataset, tableId: name }, schema: { fields: t.fields }, timePartitioning: { type: 'DAY', field: 'ts' }, clustering: { fields: t.cluster } },
      abort,
    );
    if (r.status >= 300 && r.status !== 409) throw new BqError(`BigQuery table ${name}: ${r.body.error?.message ?? r.status}`, r.status);
  }
}

// Streaming insert; insertId = the outbox id, so a resend after a crash doesn't duplicate (best-effort dedupe on BigQuery's side, ~1 min).
// skipInvalidRows: one bad row must not stop the rest of the batch. Returns the rows BigQuery rejected, by index in `rows`.
export async function insertRows(cfg: Bq, table: Tbl, rows: { id: number; json: unknown }[], abort?: AbortSignal) {
  const r = await call(cfg, 'POST', `/projects/${cfg.project}/datasets/${cfg.dataset}/tables/${table}/insertAll`, { skipInvalidRows: true, rows: rows.map((x) => ({ insertId: String(x.id), json: x.json })) }, abort);
  if (r.status >= 300) throw new BqError(`BigQuery insert: ${r.body.error?.message ?? r.status}`, r.status);
  return new Map((r.body.insertErrors ?? []).map((e) => [e.index, e.errors[0]?.message ?? 'rejected']));
}
