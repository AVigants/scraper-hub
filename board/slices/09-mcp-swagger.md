# Slice 09 — MCP + Swagger

Track: hub · Depends on: 06 · QA gate: `REPEAT=2 bash scripts/gate.sh`

## Goal
Agents (Claude Code, other MCP clients) can scrape through the hub, and the HTTP API is fully documented, both from
the same zod contract.

## In scope
- MCP over Streamable HTTP at `POST /mcp` (client key), as nice-ui does it.
- Stdio entry `npm run mcp` with env `HUB_URL` and `CLIENT_KEY`: a thin client of the running hub over HTTP. It
  never boots the hub in-process (nice-ui does; here that would start a second dispatcher on the same database).
- Tools, input schemas from `src/contract`:
  - `scrape`: one job spec, waits up to 90 s, returns the job (status, result, attempts).
  - `submit_batch`: up to 1000 specs → batch id, tickets, rejected.
  - `get_job`: id, optional wait.
  - `get_batch`: counts; optional page of results (status, after, limit).
  - `cancel`: a job or a batch.
  - `fleet`.
  - `get_host_rule`, `set_host_rule`.
- Failed jobs come back as tool results with `isError: true` and the job JSON (outcome, error), not as protocol
  errors. Over MCP, `html` is cut at `MCP_MAX_HTML_BYTES` (200000) with `html_truncated: true`; the HTTP API never
  cuts.
- Swagger pass: every route in blueprint "API" with request and response schemas from zod, examples for a job
  spec, a batch and a result, three security schemes (client key, worker key, enroll token), tags `client`,
  `worker`, `ops`. `/v1/health` and OpenAPI `info.version` report `CONTRACT_VERSION`.
- `CLAUDE.md` Commands: the `claude mcp add` lines for HTTP and stdio.

## Out of scope
MCP resources and prompts, OAuth.

## Acceptance criteria
Every wait has a deadline (board/README.md "Time limits"): a test waits at most the time named here and fails at once
when a hub, worker or stdio process it depends on has exited.
- **AC-09.1** Over Streamable HTTP with a client key: initialize, then `tools/list` shows the 8 tools with input
  schemas that carry the contract's defaults and limits. No key or a worker key → 401.
- **AC-09.2** `scrape` on a fixture page with a script → `status: done` and `result.data` within 10 s; a throwing script →
  `isError: true` with `outcome: script_error`.
- **AC-09.3** `submit_batch` (50 specs, 2 invalid) → tickets and rejected; `get_batch` pages through the results (all 48 done within 30 s);
  `cancel` on the batch cancels the queued rest; past the priority cap → `isError: true` with `priority_full`.
- **AC-09.4** Stdio: an MCP SDK client spawning `npm run mcp` gets the same 8 tools within 10 s of spawn and can scrape (done within 10 s); with the hub
  down, tool calls return a clear error within 5 s and the stdio process stays up.
- **AC-09.5** A 1 MB page with `return: ["html"]` → MCP gives 200000 bytes and `html_truncated: true`; the HTTP API
  gives the full page.
- **AC-09.6** The OpenAPI document is valid OpenAPI 3 (QA checks with any validator through npx) and lists every
  route in blueprint "API" with schemas and security; `/docs` renders.
- **AC-09.7** One source: a default changed in `src/contract` shows up in validation, OpenAPI and `tools/list`
  (QA: change one, rebuild, compare, revert).
- **AC-09.8** `/v1/health` and OpenAPI `info.version` both equal `CONTRACT_VERSION`.

## Traps
- nice-ui gotchas: Nest 12 is ESM-only (`.js` import suffixes); `@nestjs/swagger` 12 needs TypeScript ≤ 6.
- Stdout is the stdio MCP channel: nothing else may print to it (logs go to stderr).

## Reuse
`../temp/nice-ui/src/mcp/` (`mcp.server.ts`, `mcp.controller.ts`), `../temp/nice-ui/src/mcp-stdio.ts` (only the stdio
transport part), nice-ui's Swagger setup in `src/app.ts`.
