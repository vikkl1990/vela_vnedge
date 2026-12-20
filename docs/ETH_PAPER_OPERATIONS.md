# ETH Paper operations and scanner review

The ETH station keeps account exposure, reserved margin, drawdown and the alert channel in view. Operations links to live diagnostics, entry gates, scanner controls, scanner tuning, account limits and logs. The Agents page separates the selected signal's decision and receipts from the portfolio's current positions and most recent fill. Use the decision or order report to check a specific fill.

## Delivery during a rolling deployment

A fresh ETH engine binds its verified Telegram target after the isolated authentication store becomes available. It leaves the incoming command poller stopped. An engine already running an older build can continue processing its open positions during the dashboard release.

For the older build only, set `VNEDGE_ETH_ALERT_BRIDGE` on the **reporting** service to the absolute path of a private directory owned by the service user. The normal engine does not need this variable. The compatibility service uses Node 24 with the same working tree and runs the following command under a separate supervisor. It requires read access to the authenticated owner's connection and the authorization database. It never opens the trading database.

```sh
umask 077
node server/src/ops/ethAlertRelay.ts "$data" "$private" "$private/history.json"
```

Keep history on persistent storage. The reporting service writes an allowlist of active conditions and current delivery limits into `conditions.json` only for a fresh ETH-only Paper mirror with production disabled, valid configuration and no native delivery. A provider acknowledgement goes into `delivery.json`. These three paths must be distinct. Both processes discard observations older than 15 seconds. Failed attempts use the same hourly budget and back off for a minute. Repeated notices use the configured reminder interval. The relay covers operational conditions only. It does not forward fills, daily summaries or remote commands.

The readiness panel retains the engine's native channel requirement. A relay acknowledgement establishes that the provider accepted a message. It cannot establish that someone read it. At the next engine rollout verify native channel activation, verify the relay stops receiving conditions, then retire its unit and environment override. Preserve history for rollback. On rollback restore the previous reporting service command and dashboard index together. No engine restart, config change, trade reset or evidence migration is required for a dashboard-only rollback.

## Reproducing Scanner tuning

Use a private local study directory and Node 24. Follow [the momentum study](ETH_MOMENTUM_STUDY.md) with `--phase3-current`, then [the timeframe study](ETH_TIMEFRAME_STUDY.md) on that same snapshot to generate `train.json` and `check.json`. Set the boundary to the first current entry and choose a chronological split before evaluating later trades. The December 20 review uses 1797535623585 and 1797652800000 UTC milliseconds. Allow at least 40 prior bars of the slowest frame. Here `first` is the first entry and `last` the final recorded exit.

```sh
set -eo pipefail
umask 077
python3 ops/eth-exit-tape.py "$data/replay" "$((first - 172800000))" "$last" --candles > "$d/bars.gz"
node ops/eth-momentum-study.mjs "$d/controls.gz" "$d/events.gz" > "$d/momentum.json"
node ops/eth-cell-calibration.mjs "$d" > "$d/calibration.json"
node --test 'ops/eth-*.test.mjs'
```

The operator can publish a reviewed aggregate snapshot by setting `VNEDGE_ETH_CALIBRATION` on the reporting service to the absolute path of the private `calibration.json` file and restarting that service alone. The authenticated read-only endpoint validates the snapshot at startup and returns a bounded subset of aggregate fields. The displayed date range pins the study to its journal cut. It does not update automatically. Keep all raw source, ledger and tape files outside the web root and Git.

- Each scanner, timeframe, source and frozen policy is separate. The model uses earlier trades to select a candidate, excludes boundary crossings, then scores later trades. Unobserved assignments remain visible. The training screen checks sample size, distinct five-minute clusters and improvement after removing the strongest cluster. It has no authority to release a strategy.
- The entry tests use the last closed bar as observed before the signal. They check McGinley direction with a 14 period denominator, ADX 14 at 25, Supertrend 10 × 3, ordinary RSI 14 around 50, expanding Bollinger width (20 periods, two standard deviations) and prior 3m opposition. A candle gap restarts warmup. Missing features retain the original trade. Entry changes skip recorded trades without credit for future use of freed margin. `makerSaving` is an independent cost estimate on complete size and margin pairs only.
- The exit tests compare independent scanner reversals, a close through the preceding 20-bar Donchian channel, and a close at least 1.5 original ATRs adverse when tighter than the existing stop. They use the observed receipt, respect the first original action and require executable depth after arrival. All selected exits share one repriced book. The stress run adds three seconds and five basis points. Original fees, waivers, funding and protection apply. Skipping a stop does not imply profit.
- `locked.csv` contains one training choice per identity. `calibration.csv` expands each identity into alternative exit scenarios. Never add rows across scenarios or combine separately measured entry and exit gains. The [exit and retreat review](ETH_EXIT_STUDY.md) separately requires prospective evidence, at least 14 independent entry days and the existing release checks.

All study output is read-only. No report can change admission, stops, fees, position size, margin, risk controls, evidence requirements or ML RSI status.
