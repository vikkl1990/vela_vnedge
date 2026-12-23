# Meme Quant

This research system implements the ten methods in [Daniro’s post](https://x.com/Dan1ro0/status/2135480833054273709). The examples in that post do not establish an investment return. The code uses [Delta India public market data](https://docs.delta.exchange/), the desk's existing scanner definitions, and verified Meme Paper receipts. It cannot route orders, change the Paper book, or adjust production risk limits.

## Continuous monitor

The [VM service](../vnedge-meme-quant.service) launches `meme_lab/stream.mjs` under Node 24. Keep the Python package in the same working directory. The public feed tracks the current Meme market list. On a disconnect the monitor discards its flow window, reconnects and records gaps when a signal lacks contemporaneous market data. The Python reader opens the Meme ledger through a read-only mount. On first use it starts at the current signal cursor. Later restarts recover the saved cursor and learn from previously closed receipts. The newest 30,000 derived readings live in the monitor's own SQLite cache.

The authenticated Meme route pairs readings with the current account and omits anything from a different session or older than eight seconds. In **Meme quant research**, expand the row to compare the forecast in initial risk units with the Paper outcome for the same ID. The flow counter requires both trade counts and a spread estimate. Missing flow never authorizes a trade. Run `PYTHONPATH=ops python3 -m unittest meme_lab.test_lab meme_lab.test_monitor` from the repository for the calculation and restart tests.

## Reproduce the packaged study

Use Python 3.11 or newer and Node 24. The estimators and simulations require only standard libraries. Run these commands at the extracted bundle root. The same paths work at the repository root with the corresponding inputs. The browser test also requires Playwright and Chromium.

```sh
export PYTHONPATH="$PWD/ops"
mkdir -p replay
python3 -m unittest meme_lab.test_lab
node ops/meme_lab/signals.mjs inputs/history inputs/btc.json.gz replay/signals.gz
python3 -m meme_lab.study inputs/history inputs/btc.json.gz replay/signals.gz replay
python3 -m meme_lab.paper inputs/paper.json inputs/tape.jsonl.gz replay
python3 -m meme_lab.report replay
```

Open `replay/Meme-Quant.html`. The packaged Paper extract contains the inputs needed for the study, without the private depth books or service configuration. The independent receipt check needs an authorized local copy of the original ledger.

## Refresh inputs

For the same dates, the 28-day Meme history ends at 22:00 UTC on 22 December 2026. The 120-day BTCUSD history ends at 00:00 UTC on 23 December. End times are exclusive. Use an empty destination when extending the dates and check that the instrument catalogue still represents the intended market. The tape recorder opens one public WebSocket session. A future snapshot can be scored after the capture ends.

```sh
umask 077
mkdir -p inputs
node ops/meme-candles.mjs inputs/history 1797976800
python3 -m meme_lab.history inputs/btc.json.gz --end 1797984000 --days 120
node ops/meme_lab/tape.mjs inputs/history/products.json inputs/tape.jsonl.gz 420
python3 ops/meme-receipts.py "$DB" --snapshot > inputs/paper.json
```

## Model roles

| Model | Input and decision |
| --- | --- |
| Geometric Brownian motion | A one-bar adverse price scenario uses twice the estimated log-return volatility, zero drift and a one-sided 5% shock. A move greater than twice initial stop distance flags the setup. |
| Fractional Kelly | Half the binary payoff optimum, floored at zero, acts as a risk budget. Skip a simulated ticket when its planned risk exceeds this budget. No increase to the desk's minimum-size ticket. |
| Beta-binomial | A uniform prior smooths net wins for each scanner, side and frame. The payoff estimate combines this probability with mean winning and losing results in initial stop units. |
| Poisson and Skellam | Estimate net aggressor counts in 5-second buckets over at most five minutes. At least 12 complete buckets and five prints per side are required. Dispersion above two or adverse probability at least one half fails the check. Prints can be split and are not unique parent orders. |
| Glosten–Milgrom | Estimate conditional midpoint changes five seconds after buyer- and seller-initiated prints using at least five matured labels per side. Stale quotes, inverted results or a conditional spread above a quarter of the stop distance are ineligible. This proxy cannot be used as a fill. |
| Extreme value theory | Fit a generalized Pareto distribution by moments above the 90th percentile of losses with at least 50 strict exceedances and a bounded shape estimate. Flag 0.1% tail expected shortfall above five initial stop units. Missing tail evidence prevents full approval. |
| Sequential probability ratio | Compare the training break-even win rate with an alternative up to five percentage points higher. Nominal error rates are 5% on each side. A lower crossing blocks the setup. Full review requires the upper boundary. Overlapping trades invalidate an independence guarantee. |
| CUSUM | Compare the latest eight log returns against the variance of the preceding fifteen. A likelihood shift toward double volatility triggers a warning at log(20). |
| Variance ratio | Compare overlapping four-bar returns to four times one-bar variance. Require a ratio below one for Band reclaim and above one for trend-following setups. This is a regime feature, with no significance claim. |
| Conformal prediction | Fit on the older half of resolved trades. Use at least 19 strictly later, non-overlapping-with-training calibration labels for a 90% interval in stop units. Flag a lower bound below −3. Dependent markets can break nominal coverage. |

The full research decision uses every available input and stops at the first failed check. A positive result is eligible for review only. A seven-minute tape cannot establish stable order flow. The historical simulation omits the two flow gates, allows an undecided sequential test and checks the tail only when estimable. There is no claim of a ten-model historical return. The historical Liquidity scanner also needs bid and ask data, so only the actual ledger includes its fills.

## Evaluation design

- Each dataset uses one shared simulated account per test window with $1,000 starting cash. BTC and Meme are separate. The Meme universe uses the available tagged products, so membership may introduce survivorship bias.
- BTC uses one 30-day initial period followed by three 30-day tests. Meme uses 14 initial days and two seven-day tests. Earlier Meme data has already been researched. These are historical comparisons. They do not replace an untouched forward test.
- Freeze settings across all folds. Use only resolved pre-window independent ticket outcomes for fitting, with a purged split between fitting and calibration. Refit at the next boundary. No test result updates its own model. The manifest records the exact policy and data hashes.
- Canonical TypeScript scanners compute continuous closed windows. Entries use the first minute's open after a fixed delay with adverse tick rounding. Require volume at the fill minute and on the preceding completed minute. Entry participation is an approximation. Tick depth and queue position cannot be inferred from candles.
- All tests use a stop beyond the five-bar extreme, a two-risk target, and an elapsed 12-bar limit. Stop takes precedence when a bar includes both levels. The simulation waits for the next eligible printed open after the trigger bar closes and the execution delay passes. Gaps in the holding path are counted. No invented price bridges a missing minute.
- Preserve one position per symbol, ten positions maximum, 5× leverage, $50–$100 margin, 1% planned risk per trade, 5% total and the $700 new-entry floor. Account for open fees and reserved margin, and exclude symbols occupied at signal time. New signals are still observed.
- Normal simulation assumes the product taker rate plus the desk's 18% tax, its assumed 15-minute exit waiver, 2 basis points adverse per fill, 60 seconds of delay and at most 10% of prior printed volume. Thin liquidity uses both fees, 7 basis points per fill, 120 seconds and 2.5% participation. The additional shock scenario imposes a synthetic 2% adverse wick during the first 15 minutes of every sixth UTC hour and 1% extra adverse slippage for exits during that interval. These assumptions are sensitivity tests.
- The daily Sharpe ratio uses realised daily returns and a zero reference rate without annualisation. Drawdown tracks declines from the running peak of closed equity. The 95% resampling ranges use 2,000 paired circular two-day blocks. With few days, repeated hypotheses and correlated trades, they are descriptive. Funding, liquidation, market impact beyond stated costs, intratrade drawdown and hidden depth are excluded.
- The snapshot uses two distinct clocks. Paper timestamps are in milliseconds. The candle simulations use epoch seconds. Public tape features require locally received quotes and trades before the signal time. Exchange and local clocks can differ. Real desk decisions remain separate from the research reasons.

## Output files

`cohorts.csv` contains scanner, side and timeframe results in every window and scenario. `coverage.csv` records exclusions before portfolio simulation. `exclusions.csv` counts the first rejection for each simulated candidate. `fits.json.gz` contains the frozen statistical estimates. `study.json` supplies the equity paths and estimated ranges. `signals.csv` compares observed Paper decisions with research checks. `flow.csv` contains end-of-capture diagnostics. `paper.csv` summarizes all verified closed trades. A missing value means unavailable evidence.
