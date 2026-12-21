# ETH Paper depth continuity and STRAT execution study

## Scope

Only the diagnostic maintenance change belongs in the running ETH engine. Under the ETH-only Paper profile with production disabled, the ten-minute maintenance pass leaves a healthy ETHUSD depth subscription alone. The next checksum-verified update also creates a marked local diagnostic snapshot at the update's original clocks. A real snapshot can satisfy the request. This does not refresh a stale quote, cause a second fill callback or add an exchange event to the execution archive. Invalid updates still require a genuine snapshot. A stale or missing market and other desks keep their prior refresh behavior.

To check the first maintenance pass, export the diagnostic rows from the first exchange snapshot after boot in ID order. Use a read-only connection to the ETH database and select `id, symbol, received_at, kind, payload` from `depth_tape`, including ETHUSD and wildcard gaps and excluding trades. Save the JSON array as a private gzip file and run `node ops/eth-depth-check.mjs "$run/new-tape.gz"`. The check compares the complete reconstructed book before and after the local checkpoint, validates sequence and checksum, and checks the next update and final state. A gap, exchange resubscription, conflicting timestamp or missing follow-up fails verification. Diagnostic rows are never replay evidence for a historical fill.

## Reproduction

Capture the control, candle and execution files as described in [ETH_FIVE.md](ETH_FIVE.md). Use the same independent ETH Paper assignment history and wait for segments to seal. Use a private directory on the offline host. See [ETH_RUNNER.md](ETH_RUNNER.md) for the original alternatives. The engine has no dependency on the study.

```sh
set -eo pipefail
umask 077
node ops/eth-combined-study.mjs "$run" runners > "$run/runner.json"
node ops/eth-combined-study.mjs "$run" firstFrame > "$run/first.json"
node ops/eth-recovery-report.mjs "$run" "$run/report"
node --test ops/eth-*.test.mjs ops/paper-desk-study.test.mjs
```

Both replays bind the control bytes. The full study requires uninterrupted evidence through the first native action or confirmed alternative exit. The separate firstFrame study only monitors for one scanner period from the actual entry, ending earlier at the first native action. Unconfirmed requests at expiry are excluded. When the alternative has no effect, the remaining verified original receipts settle the trade. No price is imputed at expiry. Never pool the two horizons or substitute the short study for incomplete full paths.

## Interpreting the exports

- `gaps.csv` records the earliest interruption per excluded position, with millisecond clocks. A disconnect reported after the freshness window can be the first explicit invalidation following silence. Multiple positions can share the same event. A duplicate-sequence snapshot is a timing association, not proof of which exchange packet was lost.
- `strat-longs.csv` follows every funded STRAT Trap 1m long. A trigger needs the original setup candle from the author signal. A sweep uses the preceding closed bar. Historical backfill, future bars, incomplete clocks and incompatible versions cannot support the level test.
- `scanner-timeframes.csv` lists the whole cohort and every configured scanner and period. Recorded results use all actual closes. Cap uses the last fresh ask before the original execution, declining only STRAT longs priced above their own signal. Exit uses full-size protection after a verified +1R peak and two worsening readings at or below +0.25R. Combined uses both. Matched columns give the original on the corresponding evidence set. Frame columns cover the separate firstFrame test. Blank rates have no denominator.
- `comparisons.csv` also tests applying the price rule to all scanners, requiring an improved tick and requiring the signal level to hold on one or both quotes. For non-STRAT scanners the level is the reported signal price. `policies.csv` separates each direction, source and policy. `decisions.csv` explains individual exclusions, skipped entries, lost winners and early exits.

A declined entry earns zero. All other trades retain their original entry receipts and sizes. Full-size simulated exits require separate post-latency depth net of consumed quantity, with funding, fees and waived fees reconciled. Stress adds three seconds and five adverse basis points on experimental exits. No hypothetical return from reinvesting skipped orders is included. Win rates divide strictly profitable trades by fills. Inspect missed winners and wins per funded signal alongside WR. The targeted STRAT variant is exploratory after seeing the original results. A higher retrospective win rate alone cannot promote any rule.
