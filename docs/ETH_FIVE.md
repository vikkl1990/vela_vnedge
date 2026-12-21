# ETH Paper entry, protection and capital study

This offline test follows funded ETHUSD positions from the independent Paper book. The engine and dashboard do not import these modules. A new observation never opens a position or closes the opposite side. Neither the replay nor the receipt reader can grant permission to trade.

## Capture and reproduce

Use Node 24 and Python 3. Set `data` to the ETH Paper data directory and `run` to a new private directory. Use fixed UTC epoch milliseconds for `start`, `cut` and `end` within one assignment period. Choose the split before comparing results. Wait for the replay segments through the end to seal. Only the Python exporters need access to the running host. Run the replay offline. Keep raw scanner sources, controls and depth private.

```sh
set -eo pipefail
umask 077
mkdir -m 700 "$run"
python3 ops/eth-combined-snapshot.py "$data" "$start" "$end" --five > "$run/controls.gz"
python3 ops/eth-exit-tape.py "$data/replay" "$((start-300000))" "$end" > "$run/tape.gz"
python3 ops/eth-exit-tape.py "$data/replay" "$((start-162000000))" "$end" --candles > "$run/candles.gz"
node ops/eth-momentum-tape.mjs "$run/controls.gz" "$run/tape.gz" --from-window | gzip -1 > "$run/events.gz"
node ops/eth-combined-study.mjs "$run" five > "$run/five.json"
node ops/eth-five-report.mjs "$run" "$run/five.json" "$cut" "$run/report"
node --test ops/eth-*.test.mjs
```

For a live cross-check, use the same start so the reader can link both orders of a recent close. Set `since` to the first receipt time to report. Trades entered before the snapshot start are outside this check. Use a fresh output directory for each capture.

```sh
python3 ops/eth-combined-snapshot.py "$data" --pulse | node ops/eth-combined-report.mjs --pulse "$run/live-hour.csv"
python3 ops/eth-combined-snapshot.py "$data" "$start" --live > "$run/live.gz"
node ops/eth-five-live.mjs "$run/live.gz" "$since" "$run/live-fills.csv"
```

## Simulated choices

The scanner-only baseline uses actual settled trades, including fees, funding and verified waivers. The procedure keeps original scanner assignments, stops, entry sizes, leverage and native position slots fixed. All candidates reuse the historical account's reservations and receive the same preceding account history. Partial exits never create earlier re-entry slots.

| Trial | What changes |
|---|---|
| direction | Use the last available higher-frame EMA8 and EMA21 context. Try the first valid arrival with aligned direction, an improved tick in neutral conditions and a pullback against the trend. Missing history leaves the native entry. |
| protect25 and protect50 | Arm at +0.25R or +0.50R of executable net liquidation value. Two consecutive adverse depth observations and a still-positive retreat request half the remaining contracts rounded up. A stop change, position change or depth break resets confirmation. The remaining position follows its original exits. |
| clips | Where the original TP3 owns the full quantity, distribute 25% to TP1, 25% to TP2 and the integer remainder to TP3. Each early target needs a fresh trade through its level with usable volume. |
| capital | Increase the first target to 50% for crowded same-side exposure. Crowding means another position on the same scanner, two on the same frame, or at least $150 committed on the same side and more than twice the opposite exposure. |
| strat1 | On STRAT Trap 1m, check the latest same-side settlement and opposite-side entry under the same policy. A fresh, non-fallback author trigger can use confirming book pressure. Other repeats and reversals try a reclaim and can bank 37.5% at TP1. A trap cannot establish a new author setup identity. |
| five25 and five50 | Combine all five changes. STRAT probes take priority over general entry probes. The 50% crowded clip takes precedence over the 37.5% clip. The retreat threshold retains 70% of peak on crowded or guarded trades, 45% with aligned context and 55% otherwise. |

An entry probe can only accelerate an existing funded request within its original waiting period. No cooldown, fee veto, deferred replacement or new quantity is introduced. A missing opportunity retains the recorded order. The trial ends on the first native action and prices any remaining quantity from its receipts. Simulated resting partials end when a protective market clip takes over. A market request requires separate executable depth after arrival. All alternatives compete with already reserved native liquidity. Execution stress adds three seconds and five adverse basis points to alternatives. A trigger alone never establishes a fill.

## Interpretation

- `comparisons.csv` shows each assignment and timeframe. Use `period=all` for paired base and stress results for that variant. The `common` subset requires successful replay of every trial. Trades spanning the cut stay outside both the first and later windows. Empty cells have no estimate.
- `policies.csv` keeps direction, policy, scanner, source, frame and execution model separate. Historical coverage cannot certify prospective continuity. The existing evidence screen and separate win, net and residual stop checks keep candidates on hold. No study output changes a live flag.
- `positions.csv` records exclusions as well as successful trials. Count the trade only once per variant. A smaller winning trade still counts as a cut winner. A residual stop still counts as a stop.
- `capacity.csv` and `reservations.csv` describe incremental gross collateral in matched replays. Credits become available after actual simulated receipts and expire on the first native reduction. Simultaneous requests favour the less exposed side and frame. Requests use whole 0.01 ETH contracts at the observed 5× sizing and their own quote. Each credit can be spent once. These are retrospective capacity estimates only. They exclude hypothetical P&L and make no assertion about subsequent risk approval, liquidity or execution.
- `delivery.csv` checks actual scheduled closes. The live receipt export is a separate observation of the active strategy. All times in raw files are UTC or Unix milliseconds. The cash checker re-sums partial quantities, terminal orders, funding, taxes, waivers and trading fees independently of the simulated position balance.
