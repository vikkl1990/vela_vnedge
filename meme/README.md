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

## Measuring entry costs

The default entry filter mode is `observe`. After all existing checks pass, the desk records a private `entryReview` on the signal. The review uses the same fresh order book and whole quantity as the proposed entry.

- At least six of the twelve closed bars before the signal candle must have traded volume.
- The cost of an immediate full unwind must fit within one ATR of the position. Cost includes the difference between entry and opposing volume-weighted prices, contract value, size and both taker fees including tax. No early-exit fee waiver is assumed for this check. Real exit prices can differ.

Setting `MEME_ENTRY_FILTER=enforce` on the Meme Paper service makes either failed check or missing evidence reject a new entry before any fee or margin is booked. A legacy pending entry without activity data fails this check in enforce mode. Existing positions keep their original five-bar stops, two-risk-unit targets and twelve-bar time limits. The filter has no effect on exits, position sizing or cash limits.

Use a private snapshot exported with `ops/meme-receipts.py --snapshot` to measure outcomes with `node ops/meme-entry-filter.mjs "$PRIVATE/book.json"`. The comparison includes closed observation-mode trades only. It excludes historical trades without a review, open positions and enforced decisions. Rejected tickets have no observed outcome. It cannot predict replacement trades. Profit factor is undefined when there are no losses. A daily Sharpe ratio requires a separate time series of portfolio returns including open positions.

Run `node --test meme/*.test.ts ops/meme-entry-filter.test.mjs ops/meme-exit-study.test.mjs` to check both modes and the comparison.
