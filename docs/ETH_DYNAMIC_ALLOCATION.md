# ETH Paper · Capital allocation and quant research

## Dashboard

Open ETH Paper in the main workspace. Market analytics also opens from the Vela panel on the main ETH desk. The active timeframe travels in the URL. Charts show closed ETH bars with SMA and Bollinger overlays, historical windows, time at price, footprint clusters, aggregated volume, depth samples and five-frame comparison. Indicators use contiguous candles. Volume levels require covered trades. TPO uses the candle range in each selected block. Profile levels are bin centers. The 70% value area expands from the highest-volume or highest-count bin. The 3D view uses recent displayed bids and asks sampled in the browser every three seconds. Stale or missing depth is unavailable. Themes stay in the browser.

The market panels are read-only. Option strikes, call and put open interest, PCR, broker linking and order routing are outside this ETH perpetual implementation. The research dashboard is a separate offline report. Never copy the private study directory into the hosted web bundle.

## Reproduction

Use Python 3.10+ and Node 24. Set data to the ETH Paper folder, run and report to fresh private directories and start, split and end to fixed UTC epoch milliseconds. Read only a sealed window under the same assignments, sources and policy. Keep the supplementary live snapshot for matching still-open entries. The first five exports need read access on the ETH host. Run the transformations and tests offline.

```sh
set -eo pipefail
umask 077
mkdir -p "$run" "$report"
python3 ops/eth-margin-snapshot.py "$data" "$start" "$end" > "$run/ledger.gz"
python3 ops/eth-reversal-snapshot.py "$data" "$start" "$end" > "$run/supplement.gz"
python3 ops/eth-combined-snapshot.py "$data" "$start" "$end" --five > "$run/controls.gz"
python3 ops/eth-combined-snapshot.py "$data" "$start" --live > "$run/verified.gz"
python3 ops/eth-exit-tape.py "$data/replay" "$((start-300000))" "$end" > "$run/tape.gz"
node ops/eth-momentum-tape.mjs "$run/controls.gz" "$run/tape.gz" --from-window --through-cutoff | gzip -1 > "$run/events.gz"
export PYTHONPATH=ops PYTHONDONTWRITEBYTECODE=1
python3 -m eth_quant.walk_forward "$run" "$report" "$split"
node ops/eth-dynamic-study.mjs "$run" "$report" "$split"
python3 -m eth_quant.report "$report"
python3 -m unittest eth_quant.test_models
node --test ops/eth-dynamic-study.test.mjs ops/eth-margin-study.test.mjs server/src/research/ethDynamicCapital.test.ts
```

This run used start 1797788954686, split 1797874500000 and end 1797903600000. Follow [ETH_FIVE.md](ETH_FIVE.md) for the separate live fill and scanner checks. The live snapshot must contain all open positions at the cutoff. Future outcomes in that snapshot are excluded from planning. Positions carried into the original window sit in the wallet, with no assumed authority to trim them.

## How the ten modules interact

1. Roll spread uses the covariance of successive transaction changes from up to 128 recent prints. An unidentified estimate is flagged as missing, with a separate missingness term.
2. Theil–Sen estimates the robust slope of ETH midpoints against time over 15 minute samples. There was no synchronized second instrument. This is a trend feature, not a hedge ratio.
3. Z-score compares current ETH midpoint with the last 30 observed minute closes.
4. Queue imbalance uses the observed sizes at the best bid and ask.
5. A regularized logistic model forecasts whether the midpoint will increase over the next 20 seconds. It includes spread and recent return. Fit normalization and coefficients use only completed earlier labels.
6. Expected value uses the training sample's mean up and down returns weighted by the forecast probability, less the fee schedule and quoted spread.
7. The adaptive threshold adjusts after each forecast toward 20% selection. This is a ranking exercise. It cannot pause a scanner.
8. Parkinson variance uses 15 one-minute midpoint ranges. High volatility means the current volatility is above or equal to the prior training sample's 75th percentile. Otherwise a 30-minute absolute displacement divided by total path length of at least 0.35 is labeled trend. The rest is sideways.
9. Half Kelly uses forecast EV and training return variance. The result is capped and can only flag positive model size. Neither leverage nor actual order quantity can increase.
10. Historical 97.5% expected shortfall uses the worst 2.5% of prior observed losses plus current cost. The EV variant checks that tail loss on a minimum ticket fits its margin. This is a research diagnostic and does not replace any account risk limit.

Samples need closed historical inputs. After four hours of warmup, the walk-forward run refits every two hours, also splitting at the chosen boundary. It uses up to 12 preceding hours, at least 180 training pairs and a strict gap between the last training outcome and the first prediction. No missing midpoint is interpolated. The 20-second forecast is distinct from an expected return over a 15-minute holding period. The forecast cost diagnostic samples every 40 seconds. It prices a minimum-lot buy and sale against distinct post-delay depth, subtracts previously consumed quantities, handles fee waivers and excludes funding boundaries. It measures isolated round trips without assuming account buying power. The order-level replay below separately accounts for risk, stops, margin and funding.

## Allocation mechanics

The starting book is the recorded ETH wallet with one independent slot per scanner, direction and timeframe. Funding cannot be spendable before the engine's 10-second settlement delay. The simulation abstains from new trims during the first minute at a funding boundary. A previously unfunded long may request the minimum number of whole contracts from profitable shorts if short margin is at least twice long margin. A donor must have aged at least one own timeframe and passed its original policy and receipt checks. The planner protects at least three quarters of the original position, ranks by collateral per contract then net per unit risk, and refuses an insufficient basket. It excludes native exit activity. The gross-margin check never spends projected profits.

The single rule limits reductions to one contract per donor for the whole replay. Demand allows up to a quarter per donor. Consensus also requires two distinct eligible scanner requests in the preceding minute including the new request. Ranked requires a fresh probability above 0.5 and the adaptive threshold. Quant also requires positive EV, model size and tail checks. The arrival book must be able to price the whole proposed reduction at once. A new order must wait for separate settlement, independent depth and a second latency interval. Even if it fails, earlier reductions remain charged. Remaining shorts use recorded prices, with reduced lots on later exits and pro-rata funding. Stop and take-profit behavior could differ in a real account after a reduction.

Original candidate actions, policy history and scanner signals are held fixed. The simulation only adds one modeled long at a time. It records displacements of native entries. The new long exits on a setup change, stop, confirmed target or a bounded time exit after its own timeframe or 15 minutes. Stress adds 3 seconds and 5 adverse basis points on experimental market fills plus stricter target trade-through. A missing exit, negative collateral or duplicated slot invalidates that path. No output from this code can promote a rule, change a scanner or submit an order.

## Outputs and limitations

- ETH-Paper.html is a standalone, private research viewer. scanner-timeframes.csv summarizes all 66 assignments. by-scanner.csv and by-regime.csv hold all variants. The early, later and full windows overlap. Never sum them. Hourly sensitivity checks restart from observed inventory each UTC hour and include the partial hours.
- totals.csv contains account results. WR is positive after-fee closes divided by closes. Net includes fees, waivers and funding on closed positions entered in the selected interval. Marked change includes open positions using the same end bid or ask and an estimated taker closing fee. It is a valuation, not a liquidation fill. Ignore partial financial statistics on any incomplete row.
- decisions.csv, reductions.csv, simulated-longs.csv and short-opportunity.csv are simulated paths including any pre-gap diagnostics. walk-forward.csv contains out-of-sample direction scores. forecast-costs.csv contains isolated hypothetical price observations. Only live-fills.csv contains verified Paper order receipts. Position-level net repeats across receipts and should be counted once per position.
- The sample covers roughly 32 hours. It lacks independent days and contains very few 30-minute trades. Some regime groups have no native closes. No simulation is a promise of profit. No strategy was released.
