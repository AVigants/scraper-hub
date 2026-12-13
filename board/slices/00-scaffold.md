# Slice 00 — Scaffold

Track: core · Depends on: — · QA gate: `REPEAT=2 bash scripts/gate.sh`

## Goal
A bootable NestJS 12 hub with SQLite, client keys, `/v1/health`, the contract package and a test harness, copied
from `../temp/nice-ui`. Every later slice builds on it.

## In scope
- From `../temp/nice-ui`: Nest 12 ESM setup, TypeScript ≤ 6 with `strict: true`, zod 4 + `StandardSchemaValidationPipe`,
  Swagger at `/docs`, node:test. Drop the todo example, the Vue `web/` folder and MCP (slice 09).
- Layout from blueprint "Repo layout": `src/contract/`, `src/hub/`, `src/worker/` (an entry that exits with
  "not built yet"), `test/`.
- `package.json` scripts: `build`, `test`, `gate` (`bash scripts/gate.sh`), `hub`, `worker`, `key`.
- `npm test` compiles, then runs `node --test` over the compiled `test/**/*.test.js` **and** `test/qa/**/*.test.mjs`
  (QA's regression tests land there later; the folder may be empty).
- `src/hub/db.ts`: node:sqlite, WAL, foreign keys on, schema created in code (`CREATE TABLE IF NOT EXISTS`); table
  `clients (id, name UNIQUE, key_hash, priority_cap, created_at)`.
- Env with defaults: `PORT` 3060, `BIND` 127.0.0.1, `DATA_DIR` ./data. `.env.example`.
- Key CLI: `npm run key -- client <name> [--priority-cap n]` prints a new key once and stores its sha256;
  `npm run key -- list`; `npm run key -- revoke <name>`.
- Global guard: `Authorization: Bearer <client key>`; `@Public()` for open routes.
- `GET /v1/health` (open) → `{ ok: true, version, uptime_s }`. `GET /v1/whoami` (client key) → `{ client: "<name>" }`.
- Test helper: starts the hub as a child process on port 0 with a temp `DATA_DIR`, reads the real port, stops it by PID.
- `src/contract/index.ts` exports `CONTRACT_VERSION = "1.0.0-dev"`.

## Out of scope
Jobs, workers, MCP, Docker.

## Acceptance criteria
- **AC-00.1** From a clean clone, `npm ci && npm run build` succeeds; `tsconfig` has `strict: true`; TypeScript major ≤ 6.
- **AC-00.2** `npm run hub` with no env listens on 127.0.0.1:3060 and logs the address; `GET /v1/health` → 200
  `{ ok: true, … }`.
- **AC-00.3** `PORT`, `BIND`, `DATA_DIR` are respected; the hub never listens on 0.0.0.0 or `::` unless `BIND` says
  so. *Check:* `ss -ltnp` with defaults and with `BIND=0.0.0.0` (use a spare port, not 3060).
- **AC-00.4** `npm run key -- client ducky` prints a key once; the key string appears nowhere under `DATA_DIR`;
  `list` shows names, never keys; after `revoke` the key gets 401.
- **AC-00.5** `GET /v1/whoami`: no header → 401; wrong key → 401; minted key → 200 `{ client: "ducky" }`.
- **AC-00.6** `PRAGMA journal_mode` is `wal`; clients survive a hub restart.
- **AC-00.7** `npm test` uses port 0 and a temp `DATA_DIR`: two runs at once (two worktrees) both pass, and a hub
  already running on 3060 doesn't break them.
- **AC-00.8** `npm test` also runs `test/qa/**/*.test.mjs`. *Check:* drop a passing and a failing `.mjs` there; the
  suite reports both.
- **AC-00.9** `/docs` serves Swagger UI; the OpenAPI JSON lists `/v1/health` and `/v1/whoami`.
- **AC-00.10** `npm run gate` exits 0.

## Traps
- Config comes from env with documented defaults only (alpha: a Dockerfile `ENV` silently beat `.env`).

## Reuse
`../temp/nice-ui` (`src/app.ts` `createApp()`, `src/api-key.guard.ts`, tsconfig, test setup), `../ducky/src/db.ts`
(node:sqlite connection), `../ducky/src/auth.ts` (`@Public()`).
