# Slice 03b — Test stability (test-only)

Track: tests · Depends on: 03 (merged) · QA gate: `REPEAT=5 bash scripts/gate.sh` on a quiet machine

## Goal
Make the timing-fragile tests already on `main` deterministic, so the gates of slices 02 and 04 judge their own code.
Test code and test helpers only: no `src/` change. If a test is flaky because the product has a real bug, stop
with `BLOCKED:` and describe the bug.

## In scope
- `test/qa/03/batches.test.mjs` "AC-03.3 batch cancel" fails `27 !== 28`: 1 of 8 runs on main 6139656, 4 of 8 on
  the slice 04 branch. Find the race (likely: a ticket moves queued → running between the cancel and the count
  snapshot) and assert what AC-03.3 promises without relying on timing.
- `test/qa/01/protocol.test.mjs` AC-01.8 (two tests): with `LEASE_MS=1500` the test claims, then builds, gzips and
  posts 5 MB with no lease renewal (961 ms of the 1500 ms lease when it passed). Build the payload before the
  claim, or give that test its own hub with a longer lease.
- `test/dispatch.test.ts` "long-poll under a trickle" (9 of 10 jobs) and "AC-03.8 benchmark" p95 failed under the
  run.sh caps (5 CPUs, `--test-concurrency=3`). Find out why. A real lost wake-up is a product bug: `BLOCKED:`.
  A benchmark that measures CPU contention from neighbouring test files: run it in a file that doesn't share the
  run with other files' load (for example its own test file, with the heavy setup outside the timed loop), keeping
  the 50 ms p95 limit.
- Any other test that fails in your `REPEAT=5` runs: same treatment, named in the report.

## Changes earlier behaviour
None in the product. Each `test/qa/` file changed gets its own commit:
`test/qa: <file> — <AC> made deterministic (<cause>)`. No check is weakened: the same AC is asserted, the
timing dependency removed. Limits (5 s, 50 ms p95 …) stay as the spec says.

## Acceptance criteria
- **AC-03b.1** `REPEAT=5 bash scripts/gate.sh` green on the branch.
- **AC-03b.2** For each fixed test the report names the cause, and shows it failing before the fix (forced, e.g. a
  sleep in the test at the race point) and passing after.
- **AC-03b.3** `git diff main...<sha> -- src` is empty.

## Out of scope
Product changes, raising limits or caps, slice 02/04 code.
