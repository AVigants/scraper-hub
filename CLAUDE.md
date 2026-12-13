# scraperhub_v_1

ScraperHub v1.00: the scraping service Arthur's products call (Ducky first). Hub (NestJS 12) + worker
(TypeScript) in one repo. Design, job spec, data model, API, build order: `blueprint.md`.
The alpha (`../scraperhub`, `../scraperhub-worker`, live on the Pi) stays untouched.

## Rules

- The hub runs locally on fedora. ⛔ No Pi deploys until Arthur says so.
- Build in vertical slices (blueprint "Build order"): one slice → e2e → docs → commit.
- Before touching browser code, read blueprint "Traps to carry over": every ported trap gets a test.
- Test against local fixture sites and scratch DBs, never live data.

## Commands

None yet. Planned: `npm test`, `npm run hub` (:3060), `npm run worker`, `npm run key -- client <name>`.

## Diary

### 2026-12-13
- Design discussion with Arthur → `blueprint.md`. Decisions: own machines only (caller JS trusted), hub + worker
  in TS in one repo, hub local on fedora, 24 h per-entry cache, BigQuery logger instead of a dashboard, bulk +
  capped priority lanes, exam/labels kept (job requirements derived from the spec), scheduling stays with
  callers, volume not a design constraint.
- Nothing built. Next: slice 0 (scaffold from `../temp/nice-ui`).
