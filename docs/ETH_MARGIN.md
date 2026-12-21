# ETH Paper shared margin

The live desk continues to use one gross wallet for independent directions. The dashboard checks the lower bound for a taker order using the configured minimum margin and leverage, opening commission and fee tax. It only reports a market-wide shortfall when cash cannot reach that floor. It cannot certify a fill. Whole lots, stops, leverage, independent slots, concurrent reservations and executable depth still apply. There is no new entry fee filter and no change to the engine.

## Reproduce the offline comparison

Use Node 24, Python 3, the ETH-only Paper data directory and a closed interval within one independent-side configuration. Set start and end in Unix milliseconds. Use private directories for raw inputs. Follow [ETH_FIVE.md](ETH_FIVE.md) to prepare controls.gz, tape.gz and events.gz in the tape directory with the same boundaries and the from-window option. Only the two exporters below need access to the running host. Neither writes to the database.

```sh
set -eo pipefail
umask 077
mkdir -p "$run" "$report"
python3 ops/eth-margin-snapshot.py "$data" "$start" "$end" > "$run/ledger.gz"
python3 ops/eth-reversal-snapshot.py "$data" "$start" "$end" > "$run/supplement.gz"
node ops/eth-margin-study.mjs "$run" "$tape" "$report"
node --test server/src/research/ethMarginReserve.test.ts ops/eth-margin-study.test.mjs ops/eth-five.test.mjs
```

For recent actual order receipts and the scanner delivery audit use the live commands in [ETH_FIVE.md](ETH_FIVE.md). Keep the live checks separate from simulated receipts.

## What is tested

Every original signal remains in the decision log. Historical admissions and their original fills are retained unless a tested reservation or an added position displaces them. Existing positions carry their original leverage. A candidate needs enough cash for the smallest valid integer contract quantity and its entry fee. The wallet includes recorded funding, paid fees, partial releases, pending commitments and losses on open positions. Unrealized gains cannot finance another order. Checkpoints must reconcile to the original wallet and open margin. A capacity message includes either the direct margin refusal or the ambiguous risk and minimum-size refusal. The cash gap is evaluated independently.

| Mode | Reservation before accepting another same-side order |
|---|---|
| current | Recorded fills only |
| shortOnly | Save one minimum long ticket when only shorts have capital committed. Test extra longs while shorts dominate. |
| firstLong | Same reserve, try the incremental long only if no long is committed. |
| empty | Save one opposite ticket when only one side is committed. Apply symmetrically. |
| shortCrowd | Save one ticket while shorts are at least double long margin. |
| majority | Save one opposite ticket when either side is at least double the other. |
| two | Save two under the same concentration rule. |

These are conditional experiments using the recorded signals, source versions and leverage history. The code holds the 5× policy fixed and excludes unsupported leverage, sizing, stops, invalid quotes and concurrent arrival commitments. It only simulates one extra position at a time. The new orders use observed depth after latency with previously consumed liquidity subtracted. Partial targets need unused traded volume. Slippage stress adds three seconds to arrival and five adverse basis points on both market legs, with stricter target prints. Fees and waivers come from the archived policy.

The extra positions have bounded exits. A stop, a completed target sequence or a setup change can end a trade earlier. Otherwise an executable market exit is requested after 15 minutes or one scanner period measured from the decision. These are sensitivity tests. They cannot establish what a fully independent live scanner would have earned until its own exit. Retained trades use actual receipts even in stress. This does not regenerate future leverage records, scanner signals or every account risk decision. A missing exit freezes further modeling for that scenario. Summary WR and net are suppressed for incomplete paths, slot conflicts or collateral deficits. Ignore other financial fields on incomplete rows. Right-censored signals are never treated as fills.

## Read the exports

- **scanner-timeframes.csv** lists the account, all five frames and each assigned scanner and frame. Reserve columns refer to shortOnly at 15 minutes. Frame columns change the horizon. The firstLong columns show the narrower experiment.
- **results.csv** separates both directions and gives each mode, horizon and stress condition. **totals.csv** also tracks displacement, open exposure and wallet effects. WR divides positive closed net results by closed positions. Open positions and pre-window positions are excluded from closed-trade statistics. The wallet calculation still includes them. Blank rates have no denominator or lack a complete path.
- **decisions.csv** records actual actions, policy IDs, source hashes, minimum cost and modeled decisions. **hypothetical.csv** contains only experimental receipts. **manifest.json** includes private input fingerprints and the cutoff.

The study is research only. It cannot change the Paper account or authorize a release. Reassess any candidate on independent days and matched scanner, timeframe, side and policy evidence before promotion.
