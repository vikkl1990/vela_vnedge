# ETH Paper entry quality and protecting winners

This offline study pairs each closed ETHUSD position with alternatives using its original scanner, timeframe, direction, source, policy and execution model. The engine does not load the study. Neither the replay nor the reporting code can activate a rule. Independent signals remain active, with no cooldown or cross-side veto.

## Reproduction

Use the read-only capture procedure in [ETH_FIVE.md](ETH_FIVE.md) through generation of `events.gz`. Use one uninterrupted assignment period and a fixed decision split in epoch milliseconds. Keep the captured account and market files private. Run locally with Node 24.

```sh
set -eo pipefail
umask 077
node ops/eth-combined-study.mjs "$run" runners > "$run/runner.json"
node ops/eth-runner-report.mjs "$run" "$run/runner.json" "$cut" "$run/report"
node --test ops/eth-runner.test.mjs
```

Use the live receipt and delivery checks in [ETH_FIVE.md](ETH_FIVE.md) separately to check the current policy. Simulated receipts are never live fills.

## Alternatives

- `quoteCap` rejects chasing beyond 10% of the signal-to-stop distance, with at least a tick of tolerance. `quoteFade` checks for a move of at least 25% toward the stop. `quoteBand` combines them. These use the fresh recorded quote at submission.
- `arrivalCap`, `arrivalFade` and `arrivalBand` require both a fresh post-ready quote and the original executable book, accounting for consumed depth. An incomplete or stale book cannot support these alternatives.
- `confirmFade` requires two distinct fresh quotes that both show a move of at least 25% toward the stop. The second must worsen after the order is ready and before the native fill. None of these alternatives reprice a fill or use an entry fee veto.
- `hold1` and `hold2` arm at a full-size executable net gain of 1R or 2R. They act on a retreat to 45% or 60% of peak respectively. `failure` arms at 1R and waits for two readings at or below +0.25R. All three require two declines in executable price, midpoint and net return over at least two seconds. A trigger requires positive net return and never takes a partial at the peak.
- `joint` pairs quoteBand with hold1. `patient`, `fadeAndProtect`, `bookAndProtect` and `confirmAndProtect` pair failure with quoteBand, quoteFade, arrivalBand and confirmFade respectively.

Original stops and exits have priority. An experimental market exit requires full executable depth after the latency interval. The receipt check independently verifies price, volume, clock, available depth, funding, fees and waivers. Stress adds three seconds and five adverse basis points to the alternative exits. A missed opportunity earns zero, with no credit for hypothetical reuse of capital or freed depth. This compares decisions on the same funded signals. It cannot predict which unfunded signals would fill under a different portfolio.

## Reading results

- `scanner-timeframes.csv` shows all recorded closes first. The remaining columns compare the original policy, failure and confirmAndProtect on one shared set of evidence-complete positions. An empty WR or net field indicates no denominator. WR is the percentage of filled trades with strictly positive net P&L. A big winner earned at least the original cash risk after fees.
- `comparisons.csv` contains every trial, including early and later periods and a common exit sample. Trades spanning the split are in the full period only. Compare each variant to its own matched original. Wins per matched signal include skipped trades in the denominator. A skipped winner and a winner cut by an exit are counted separately.
- `decisions.csv` provides position-level exclusions, actions and outcomes. Prices for hypothetical exits are simulated. `delivery.csv` counts scanner evaluations independently of order admission.
- `policies.csv` separates each side and policy for review. The existing retreat evidence checks require sufficient matched controls, independent days, paired triggers, stressed profitability and certified continuity, among other conditions. This historical screen supplies no prospective certification. A research result cannot promote a strategy. `manifest.json` records the observation window, hashes, incomplete positions and receipt counts.

Treat follow-up rules selected after inspecting earlier results as exploratory. Evaluate the frozen rules on new data before considering any change to ETH Paper.
