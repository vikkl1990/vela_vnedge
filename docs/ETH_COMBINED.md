# Independent ETH Paper experiments

This study compares five changes on recorded ETHUSD Paper decisions. The live engine continues scanning each assigned timeframe and maintaining independent long and short slots. Neither the study nor its health check can route orders, update settings, remove a hold, release an experiment or restart services.

## Check current delivery

Run the following with Node 24, Python 3 and a read-only view of the independent ETH Paper data directory. The producer can run on the host and stream to the local reporter. The compact mode omits the policy and market archives.

```sh
set -eo pipefail
umask 077
python3 ops/eth-combined-snapshot.py "$data" --pulse |
  node ops/eth-combined-report.mjs --pulse "$private/live-hour.csv"
```

For each assigned scanner and timeframe the check enumerates the UTC boundaries in the last hour, allowing 15 seconds for the most recent dispatch to finish. It compares unique delivered bars with due bars and exits with code 2 for missing, failed or duplicate delivery. It counts all entry decisions in the hour separately, including blocked ones, and reports open positions by side at read time. A scanner can evaluate every bar without finding a valid setup. A newly caught signal may still be pending. Use a period with unchanged assignments. The check compares the configured set at capture time against the whole window.

## Reproduce a historical run

Use a bounded interval of independent execution with one fixed scanner configuration. Supply start, cut and end in UTC epoch milliseconds, with the end exclusive and after the cut. Choose the training cut before comparing candidates. Both sides of the split need independent closed positions to draw conclusions. Wait for the end to be sealed. Run the CPU-heavy replay off the engine host. Keep the snapshot and archives private, including scanner sources and policy settings.

```sh
set -eo pipefail
umask 077
mkdir -m 700 "$run"
python3 ops/eth-combined-snapshot.py "$data" "$start" "$end" > "$run/controls.gz"
python3 ops/eth-exit-tape.py "$data/replay" "$((start-300000))" "$end" > "$run/tape.gz"
python3 ops/eth-exit-tape.py "$data/replay" "$((start-162000000))" "$end" --candles > "$run/candles.gz"
node ops/eth-momentum-tape.mjs "$run/controls.gz" "$run/tape.gz" --from-window | gzip -1 > "$run/events.gz"
node ops/eth-combined-study.mjs "$run" > "$run/results.json"
node ops/eth-combined-report.mjs "$run/results.json" "$run/report" "$cut"
node --test ops/eth-*.test.mjs
```

The snapshot requires a locked ETH-only Paper profile. The control importer reconciles the position, native order receipts, frozen policy, source, stop, executable depth, fees and funding. It refuses an unreconciled cohort. The tape reader checks segment checksums and continuity, binds events to the compressed control snapshot and reserves real trades and depth before spending simulated liquidity. Entry and exit orders on the same side of a book share consumption within each hypothesis. No price is extrapolated past the retained depth.

## Experiment design

1. **Directional context** uses 21 complete higher bars received before each decision. The mapping is 1m to 5m, 3m and 5m to 15m, 15m to 30m and 30m to 1h. Hourly closes require both aligned 30m halves. The last close and EMA8 must both agree with the EMA8 and EMA21 ordering for a directional classification. Missing or mixed history uses the neutral plan. No direction is vetoed.
2. **Earlier entry** checks the first qualifying one-second observation after the recorded ready time and before the original fill. It walks the full original quantity with quote, impact, tick, stop, targets, leverage and margin checks. Only a price that fits the frozen quoted margin and stop distance is used. For shorts this conservative comparison requires matching the frozen bid. A missing opportunity keeps the recorded entry. An intervening level, funding boundary or depth gap makes an accelerated comparison indeterminate. No signal is backdated. The experiment does not reprice rejected orders or reallocate capital.
3. **Dynamic partials** use the native three-target ladder where the full size originally rested at TP3. Aligned trades allocate 25%, 25%, then the remainder. Opposed trades allocate 50%, 25%, then the remainder. The neutral plan uses thirds with integer rounding. Existing partials are preserved. A correctly signed trade must cross the target after arrival with unspent quantity. Partial execution starts on the native clock even when the entry estimate is faster.
4. **Retreat** tracks executable net liquidation value in units of initial risk. Aligned, neutral and opposed positions arm at 0.25R, 0.18R and 0.12R, respectively. A distinct, still-positive observation at or below 45%, 55% or 70% of peak requests a market exit. It must fill on fresh post-latency depth before the native action. The realized price can lose money. The runner variation takes half the residual rounded up and leaves the rest on native protection. It is an exploratory follow-up.
5. **Calibration** groups by scanner, timeframe, side, source, execution model and policy. It fits only outcomes closed before the cut, sets aside overlapping trades and reports later entries separately. The exploratory selector checks improvement after removing the best five-minute cluster, stressed results, winner damage and coverage. It can only nominate a research candidate. The existing retreat review receives no prospective continuity certification. Its minimums of 50 controls, 20 paired retreat triggers, 90% coverage and 14 entry days, along with the existing execution and evidence requirements, remain unchanged.

## Read the results

Open `Review.html` locally. The report contains aggregate numbers and runs without network access. The scanner table includes untraded assignments. `side-policy.csv` and `calibration.csv` provide identity-specific results. `comparisons.csv` uses each rule's paired cohort. Use `common.csv` when comparing multiple alternatives on identical trades. `trades.csv` lists exclusions and the combined alternative by position. The actual closed comparison only includes trades entered and closed in the window. Eight-hour funding boundaries, cash fees and fee waivers follow the original model. Drawdown here uses cumulative closed-trade net at final exit times.

Tests preserve the original funded orders, scanner levels, observed stop amendments and native terminal receipts. They estimate the direct effect on those trades. A changed portfolio would also change future reservations, re-entry opportunities, triggers and equity. The analysis gives no credit for that. Stress adds three seconds and five basis points to new execution decisions, with additional trade-through distance for resting clips. It leaves the original control fills as recorded. Different paths can end at different times relative to a tape interruption. A gap longer than three seconds or a recorded depth interruption before the required action excludes the comparison. Missing data never counts as a win or a zero-dollar trade.
