# Phase 1 safety nets

This phase changes development checks, tests and formatting. It does not change the account configuration, execution policy, source readers, evidence requirements or repository visibility. No VM restart is needed to activate CI checks.

## Replay parity

Run `npm run test:parity --workspace=server`. CI runs this under Node 22 and the pinned production Node 24.22.3. It compares readable JSON and SHA-256 digests against five committed baselines, and requires every scenario to produce a fresh report. Artifacts are under `server/.test-artifacts/parity/` and uploaded by CI.

| Baseline | What it covers |
| --- | --- |
| `app-entry-targets` | Real App, synthetic exchange/Pine fixture, closed-bar signal, pending entry, target fills, persisted signals/orders/positions/policies |
| `execution-risk-stop` | Accepted execution inputs, enabled risk layer, position refusal, funding, stop costs/GST, restart and pair cooldown |
| `execution-maker-expiry` | Pending resting entry, restart, no crossing tape, expiry with no invented fill |
| `shadow-causal-partial-restart` | Paired shadow readers, causal depth exit, partial liquidity, reused depth after restart, frozen experiment policies |
| `shadow-maker-timing-fees` | Both reading arms, stale/pre-placement tape, touch versus trade-through, exact entry time, maker costs/GST |

These are owned synthetic scenarios, not a captured account feed or exhaustive proof of trading equivalence. The App fixture disables portfolio risk; the separate risk scenario enables it. The accepted-input replay does not reconstruct historical scanner admission or exchange queues. Existing focused recovery, reader, risk, depth and evidence tests remain required.

Canonicalization sorts object keys only. Prices, precision, timestamps, row IDs, ordered fills, quantities, fees and policy/cohort/source/evidence identities remain significant. No elapsed-time or financial tolerance masks a changed outcome. Guard tests deliberately change quantity, fees and policy identity and require a failure.

The audit configuration fingerprint also includes the deployment commit. Owned replay fixtures supply a fixed `unknown` build label through a scoped test-only metadata read, before any trade, so the same inputs work in both a worktree and a normal CI checkout. The read mock is restored immediately; a subprocess regression tests a normal checkout layout. All actual fingerprint fields are still compared, and policy/source/cohort/evidence identities are not normalized or omitted. Production fingerprinting has no test switch and is unchanged.

Baseline updates must be intentional and reviewed:

```sh
VNEDGE_UPDATE_PARITY=1 npm run test:parity --workspace=server
git diff -- server/test/fixtures/parity
```

CI refuses baseline generation. A changed baseline must explain the intended behavior change and supporting evidence. Never update a baseline to make a refactor or formatting pass green. Never commit account journals, credentials, private captured feeds or restricted third-party source as fixtures.

## Architecture debt

Run `npm run architecture:check --workspace=server`. The initial inventory has 308 production/shared TypeScript files, 1,013 distinct runtime import edges, two cyclic components involving 15 files, 30 edges within cycles and six forbidden boundary edges. Runtime relative imports/re-exports are included; type-only, dynamic and external imports are excluded. This is an explicit static inventory, not a complete runtime dependency proof.

Boundaries prohibit shared-to-application dependencies, server-to-dashboard dependencies, core-to-composition/API/CLI/ops dependencies, and config-to-domain validation dependencies. ESLint warns about these production imports. The architecture checker rejects new offending edge identities, including replacing an old violation with a different one at the same count. CI also compares the committed baseline with the PR base (or previous push), preventing a PR from increasing its own allowance.

After removing debt, run `npm run architecture:update --workspace=server` and commit the reduced baseline. That command refuses growth. Existing cycles are measured, not fixed in this phase; their runtime functions require more than moving type declarations.

## Formatting, coverage and persistence

Use `npm run lint --workspace=server` and `npm run format:check --workspace=server` after the repository's root `npm ci`. Server checks reuse the existing locked workspace ESLint/TypeScript/Prettier installation; no dependency or lockfile update is needed. Formatting is isolated in a mechanical commit; third-party Pine and golden JSON are excluded. Lint begins with correctness checks and warning-only import boundaries; strict typing stays enforced by TypeScript. Existing `any`/style debt is not represented as resolved.

Ten TypeScript files are also excluded from Prettier: `ml/features.ts`; Pine `worker.ts`, `provider.ts`, `strategyLedger.ts`, `libraries.ts`; scanner `extractor.ts`, `reading.ts`, `rules.ts`; `research/executionEvidence.ts`; and `paper/tradePolicy.ts`. Existing ML feature and scanner certification identities hash raw file bytes, and scanner certification additionally hashes the entire root lockfile. Research snapshot producer hashes include function source text from the last two files. Preserve all eleven files byte-for-byte during this phase, even when emitted programs would be equivalent. A committed identity guard checks `FEATURE_SCHEMA`, `SCANNER_RUNTIME` and producer source hashes against the pre-refactor baseline during parity and full tests. Future intentional source/runtime changes require an evaluated identity migration; do not silently reinterpret old evidence. Correctness lint still covers the excluded TS files.

`npm run test:coverage --workspace=server` runs the full server suite with Node's experimental coverage support, prints the report and writes LCOV to `server/.test-artifacts/coverage.lcov`. CI collects it on Node 24 with no minimum threshold. Test/support files are excluded from coverage; V8 coverage under native TypeScript stripping remains diagnostic, not a source of evidence eligibility.

Direct config/DB checks cover corrupt/missing startup state, atomic write failure, rejected partial changes, cold reopen, frozen policy/book/evidence preservation, nested rollback and observer failure after commit. A saturated file-WAL diagnostic load test uses 2,060 legacy receipts, full 512-window/128-source caches and 320 captures of 1,500 bars. The portable indexed/non-correlated query-plan check remains the primary guard; a generous 250 ms capture-p95 ceiling additionally catches severe CI stalls. This is not a full VM scheduling benchmark.

## Next boundary

Do not combine database migrations, book renaming, scan-pipeline extraction or dependency-cycle changes with this phase. Later phases must keep these baselines unchanged unless an independently justified behavior correction is explicitly intended. Account and shadow dependency objects must retain their separate routing, risk and evidence contexts. Full production exchange restart/cancel/partial-fill certification remains separate from these paper safety nets.
