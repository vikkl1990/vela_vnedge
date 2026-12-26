# Trend Paper

A Paper desk that trades one rule: the daily breakout. Open **Trend Paper** in the desk switcher or go to `/desks/trend`.

## The rule

On ten Delta India perpetuals (ETH, BTC, SOL, XRP, DOGE, BNB, ADA, LINK, AVAX, LTC), using closed UTC daily candles:

|       | Long                      | Short                     |
| ----- | ------------------------- | ------------------------- |
| Enter | Ask above the 55-day high | Bid below the 55-day low  |
| Stop  | Entry − 2N                | Entry + 2N                |
| Exit  | Bid below the 20-day low  | Ask above the 20-day high |

N is Wilder's 20-day average true range at entry. The stop is fixed at entry; the 20-day level moves each day. One position per coin, a tenth of the balance each, whole contracts, no leverage and no pyramiding. A coin that exits waits for the next UTC day before it may enter again.

## Why this rule

It is the only rule that survived the checks run on this project's data: on Delta daily candles from February 2024 to December 2026, at 7.9 bps a side, it was positive on 8 of 10 coins, in both halves, at doubled costs and without its five best days. It is **not proven**: the alpha t-statistic was 1.1 against a bar of 3, and 2025 was a losing year. The desk exists to collect live Paper evidence, not to assert an edge.

Differences from that test: fills here are at the live bid or ask instead of the daily level; funding is charged; a coin waits a day after an exit.

## Account and costs

- Starts at $1,000. Balance moves only by closed results, fees and funding.
- Taker fee 0.05% plus 18% GST on each side.
- Funding is charged at each 8-hour settlement (00:00, 08:00, 16:00 UTC) at the ticker's rate and mark. Settlements missed while the service was down are charged at the current rate, which is an approximation.

## What runs

`trend/service.ts` is an independent service. It only calls public Delta India market data over HTTP GET: products every 30 minutes, daily candles every 10 minutes, tickers every 5 seconds. It has no exchange key, no order connection and no access to the ETH desk. It keeps its ledger in `$TREND_DIR/state.json` and publishes `$TREND_VIEW/view.json` every 5 seconds. Beside it, `history.json` carries the closed trades and day totals that the cross-desk Journal and Performance pages read; the Platform page shows the desk as a fourth account. The API serves that file read-only at `GET /api/paper/desks/trend` and refuses a view older than 30 seconds. There is no control route.

A coin is not traded while its quote is older than 15 seconds, its daily candles have a gap or lack yesterday, or its contract size is unknown; the page says which. An open position's stop is still enforced during a candle gap.

## Operation

Install the `trend` and `shared` sources below `/opt/vnedge-trend-paper` and the unit `ops/vnedge-trend-paper.service`. The API reads `/run/vnedge-trend-paper` (override with `VNEDGE_TREND_VIEW`).

```sh
node --no-warnings --test trend/trend.test.ts
node --no-warnings --test server/src/isolation/trendRoutes.test.ts
```
