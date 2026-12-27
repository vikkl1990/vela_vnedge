# Meme Paper

Open **Meme Paper** from the trading desk switcher or go to [/desks/meme](https://vnedge.129-225-94-85.sslip.io/desks/meme). The selected instrument and timeframe are navigation preferences. The engine continues scanning the full market list while the browser is closed.

## What runs

The [reference demo](https://x.com/imryven/status/2135163854695055577) shows a ranked terminal and describes 20 open source projects. It does not publish entry thresholds, trained parameters, source code for the terminal or a verified return. This implementation uses deterministic TypeScript rules. It makes no claim to have trained the models in that list.

Every five minutes the [Delta India product catalogue](https://api.india.delta.exchange/v2/products?contract_types=perpetual_futures&states=live&page_size=500) supplies live vanilla perpetual contracts tagged `meme`. Contracts with invalid specifications are excluded. Restricted and reduce-only products cannot open new trades. This is an exchange category across networks. A token missing the tag is outside the universe. BTCUSD, ETHUSD and SOLUSD are explicitly excluded.

On 1m, 3m, 5m, 15m and 30m, the service checks the most recent continuous window of up to 96 closed exchange candles. At least 50 bars and a recent, uncrossed two-sided quote are required. Candles with no volume cannot trigger entries. Each market and timeframe produces these readings.

| Scanner | Long | Short |
| --- | --- | --- |
| EMA 9/21 | Fast EMA crosses above slow | Fast crosses below slow |
| Momentum | Close exceeds prior 12 highs and momentum exceeds 65 | Close breaks prior 12 lows and momentum falls below 35 |
| Liquidity | Relative volume ≥ 1.5, bid imbalance > 0.2, green bar, fast above slow | Relative volume ≥ 1.5, imbalance < −0.2, red bar, fast below slow |
| Band reclaim | Low breaches prior 12 lows and lower two-deviation band, then closes above that prior low on a green candle | High clears prior 12 highs and upper band, then closes below that prior high on a red candle |

The rank uses 55% directional strength, 45% liquidity and a deduction of 30% of the risk score, clamped to 0–100. Momentum combines five-bar displacement and the EMA gap in ATR units. Liquidity uses 24-hour turnover, smaller quoted side, relative volume and spread. Risk uses spread, normalized ATR, thin liquidity and absolute imbalance. A high rank can describe a short. Rankings are descriptive. Entry decisions use actual triggers and limits. Multiple triggers are logged separately. The first eligible signal reserves that contract while waiting for depth.

## Paper account and evidence

The new account starts with $1,000 and uses whole lots at 5× leverage with $50–$100 margin. It allows one active order or position per contract, at most 10 positions, planned stop risk of 1% per trade and 5% overall, based on the lesser of cash and $1,000. New entries stop below $700 cash. Open positions retain their exits during an entry pause. An entry pause cancels waiting entry intents. A confirmed manual close waits for a new executable book.

The stop is one tick outside the latest five bars. The take-profit is twice the distance from the volume-weighted entry to the stop. The time exit starts after 12 bars of elapsed holding time. A quote alone cannot fill. The order book must be fresh, uncrossed, on the correct side and deep enough to execute the entire quantity after a 750 ms delay. The trigger snapshot cannot fill an exit. The simulated price walks up to 50 displayed levels. There are no guaranteed stop prices. Thin books, data outages, polling delays and gaps can cause worse losses or leave an exit outstanding.

The ledger uses product taker fees with 18% tax, assuming enrollment in the [Delta futures scalper offer](https://www.delta.exchange/support/solutions?articleId=80001149608) for eligible exits within 15 minutes. This is a Paper assumption. It does not confirm user enrollment. Funding, liquidation and hidden liquidity are excluded. Cash includes fees on open positions. Realized net and win rate use only closed trades. Results rebuild from every committed receipt. The journal displays the latest 100 fills and 160 decisions.

## Operation

The independent service uses Node 24 and the built-in SQLite module. Install the `meme` and `shared` sources below `/opt/vnedge-meme-paper` with the layout in this repository. [The systemd unit](../ops/vnedge-meme-paper.service) sets the runtime and state directories. Keep the state directory private. Include the ledger in host backup planning using SQLite online backup. Never replace it with a fresh database during an upgrade.

The service only calls public [Delta India market data](https://docs.delta.exchange/) over HTTP GET. It has no exchange order connection, key requirement or ETH wallet access. The isolated dashboard server reads atomic snapshots under `/run/vnedge-meme-paper`. The local control socket accepts pause, resume and close. Only a trade-authorized user can send these requests through the API. A stale service snapshot disables controls.

Run the following commands at the repository root. The last command reads the ledger on the host and checks each fill against its depth, fee, timing, balance and trade state. It emits CSV to standard output and a reconciliation summary to standard error.

```sh
node --test meme/meme.test.ts
node --test server/src/isolation/memeRoutes.test.ts server/test/meme-isolation.test.ts
(cd dashboard && npm run test:browser -- memeDesk.spec.ts paperDesks.spec.ts)
sudo python3 ops/meme-receipts.py /var/lib/vnedge-meme-paper/meme.db > meme-fills.csv
```

## Forward tests in observation mode

The optional [forward observer](forward/observer.ts) measures two rules independently. It has no order interface. Its inputs are the desk's published view and closed candle files, including the product units and fees saved with each window. The [service definition](../ops/vnedge-meme-forward.service) uses a separate user, a read-only view, private storage and no exchange or control socket access. The observer can continue measuring while Paper entries are paused. The original scanners, positions, fills, controls and purse remain independent.

| Test | Entry | Exit |
| --- | --- | --- |
| Momentum reversal 3R | On 15m or 30m, watch the prior 12-bar level from a Momentum breakout. Enter the opposite way on the first close back through that level in the next three bars. A directional retest within 0.15 breakout ATR that closes beyond the level cancels the watch. | Stop one tick outside the last five bars at confirmation. Target 3R. Time limit 24 frame durations. |
| Band reclaim + trail | On any desk frame, require a Band reclaim trigger, a close back through the breached band and volume at least 1.5× a positive preceding 20-bar average. The stop distance must cover four times both taxed fees plus 4 bp of round-trip slippage, or 63.2 bp at a 5 bp fee. | Keep the five-bar stop, 2R target and 12-frame limit. After a minute closes at least 1R ahead, tighten the stop to one signal ATR behind that close for subsequent minutes. |

Each rule also runs a filtered comparison with a separate balance. At confirmation it requires six or more traded candles among the preceding twelve and a positive measured spread. The larger of that spread and the 4 bp modeled slippage floor, plus both taxed fees, must fit inside one signal ATR. Both versions keep the same fill and exit model. The estimate uses the quoted spread at the signal and cannot establish full-size execution costs. Filter rejections are a subset of total rejections.

R is the distance from the modeled entry to the original stop. Each rule has its own continuous simulated $1,000 balance with whole lots at 5×, $50–$100 margin, one position per symbol, ten total, 1% planned risk per setup, 5% total planned risk and a $700 entry floor. The observer accepts the same 50–96 continuous closed bars as the desk. It uses the published signal, so short windows may differ from the 96-bar historical study. The private `coverage` table counts expected, accepted and shorter windows per minute. It checks the current minute after the desk's 30-second scan window, accepts only scans published within that window and skips late decisions. A missing confirmation invalidates the corresponding watch. An inactive candle consumes one bar of the watch without confirming a trade.

Entries use the minute open 60 seconds after confirmation. The entry minute must trade, and size cannot exceed 10% of the preceding minute's volume. Missing entry minutes reject the setup. On a stop or target touch, wait for the minute close plus 60 seconds. On timeout, wait until the limit plus 60 seconds. Use the next traded open, with stops first on ambiguous bars. These are delayed candle estimates. They cannot establish historical order-book availability. Both fills include 2 bp adverse movement rounded against the trade. Fees include 18% tax and the desk's assumed exit waiver through 15 minutes. Funding and liquidation are excluded.

### Results and recovery

Expand **Meme forward tests** on the Meme Paper page. This read-only panel appears only for a recent observation matching the current Paper account start. The scan counts cover the latest minute. The missed-minute count tracks skipped processing cycles. Each row shows setups, pending and open observations, rejections, incomplete paths, closed results, net win rate, profit factor and unannualized daily Sharpe. Net includes both applicable fees. Profit factor is blank without a loss. Sharpe uses the mean divided by the sample standard deviation of daily equity returns at zero reference rate, including idle days and open marks at midnight IST. It needs at least seven complete returns with nonzero variance. The first partial day and unavailable daily marks are excluded.

The unit expects Node 24 and the repository's `meme` and `shared` directories under its working directory. It is independent of the Paper unit and requires separate activation. It stores a transactional cursor, pending confirmations, open observations and daily statistics in the private `forward.db` under its own state directory. The `events` table retains setup, rejection, entry, close, incomplete and midnight evidence keyed by account and processing minute. Detail timestamps are Unix milliseconds. The database is capped at 65,536 pages. A write failure prevents cursor advancement. The dashboard drops an expired result after two minutes.

Restarts recover existing state without re-entering historical setups. Open paths can catch up from the available 50–96 minute history. An unrecoverable path is marked incomplete, excluded from closed results and suppresses Sharpe for that rule. A new Paper account starts a separate observation session. Previous sessions remain private.

Run the targeted checks from the repository root.

```sh
node --test meme/*.test.ts ops/meme-exit-study.test.mjs server/src/isolation/memeRoutes.test.ts server/test/meme-isolation.test.ts
npm run test:browser --workspace=dashboard -- memeDesk.spec.ts paperDesks.spec.ts
```

## Entry depth and research

Before accepting an entry, the desk also walks the opposite side of that same fresh order book for the entire proposed size. It rejects a missing full exit or an average exit price at or beyond the stop. The rejected signal retains its depth and size in the private ledger. No fee, reservation or execution receipt is created. This check cannot guarantee future stop liquidity.

The scanner permits five concurrent candle requests with one outstanding request per symbol. A short response can retry with a larger lookback. The original continuity checks and all overlapping candles must agree. Depth polling has three slots and gives pending exits priority. Slow requests do not hold up unrelated slots.

The optional research recorder keeps both sides through position size for trades observed since entry. A closed path is compressed into a separate private SQLite file, `exit-paths.db`. Recording is bounded at 2 MiB per trade in memory and 64 MiB of database pages. The recorder stops saving on storage failure or under 1 GiB free. It never prunes the fill ledger. A restart loses incomplete paths. Include the separate database in backup plans. Incomplete paths are excluded from exit research.

The following commands use a private analysis directory, a copy of the ledger, and the two rollout times in Unix milliseconds. Set QUOTE_MS for top-of-book validation and DEPTH_MS for full-size validation. Run the candle study against an existing directory produced by `ops/meme-candles.mjs`. Keep the private JSON extracts out of public reports.

```sh
umask 077
mkdir -p "$REPORT"
python3 ops/meme-receipts.py "$DB" --snapshot > "$PRIVATE/book.json"
python3 ops/meme-receipts.py "$DB" > "$REPORT/meme-fills.csv"
node ops/meme-entry-audit.mjs "$PRIVATE/book.json" "$REPORT" "$QUOTE_MS" "$DEPTH_MS"
python3 ops/meme_quant.py "$PRIVATE/book.json" "$REPORT"
node ops/meme-walk.mjs "$HISTORY" "$REPORT"
python3 ops/meme-review.py "$REPORT" "$DEPTH_MS"
node --test meme/*.test.ts ops/meme-exit-study.test.mjs
python3 -B ops/test_meme_quant.py
```

For exit research, use `python3 ops/meme-receipts.py "$PATH_DB" --paths > "$PRIVATE/observations.json"` to export saved samples from a copy of `exit-paths.db`. Run `node ops/meme-exit-study.mjs "$PRIVATE/book.json" "$PRIVATE/observations.json" "$REPORT" "$DEPTH_MS"`. The control replay must match the actual intent and receipt. The alternative requests an exit after net executable profit reaches 0.20 times initial price risk and then falls to 0.10 or below. It waits for a later executable book and applies the desk's ordinary fees. It excludes manual exits, mismatches and observed gaps over six seconds. No additional trades are assumed.

The variance ratio and volatility shift studies compare the same scanner rules over two 14-day candle periods and separately on actual filled tickets. Historical quotes are unavailable for the Liquidity scanner. Ordered trades can overlap and exhibit dependence. Raw win rates, smoothed probabilities, stressed price moves, conformal band hits, sequential likelihoods and half-Kelly values are descriptive only. The desk never reads the reports for order decisions.
