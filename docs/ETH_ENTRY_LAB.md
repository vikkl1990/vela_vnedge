# ETH Paper entry and stop review

Use the independent ETHUSD snapshot procedure in [ETH_COMBINED.md](ETH_COMBINED.md) to produce private controls, candles and events for one unchanged assignment window. Rebuild events after changing the controls. Keep source data, registry and generated reports outside version control. Use Node 24 and Python 3. The registry needs no access to the running service.

```sh
umask 077
node --no-warnings ops/eth-entry-pipeline.mjs "$snapshot" "$private/registry" "$cutMs"
```

Supply an integer UTC millisecond boundary between the start (inclusive) and end (exclusive). Use the start for a separate evaluation-only window. Keep intervals disjoint when comparing runs. Every invocation creates a separate attempt directory. Repeating an input does not create independent proof. Compare the run IDs and position IDs before aggregating.

## How the five components work

1. The research agent uses deterministic rules and only closed training positions. The plan lists nominated hypotheses per scanner, timeframe, direction, execution model, policy and scanner source. It is saved before replay. Other variants serve as diagnostic controls. Actual win rate counts strictly positive net receipts.
2. Replay reserves recorded fills first. The five entry probes try the first available book, a tick improvement, a pullback, a reclaim or supportive quote changes. Each may advance a funded taker fill during the original wait. Without an executable alternative the original fill stands. Both notional and risk are bounded by the original reservation, which limits better short prices to the reserved bid. The quantity, levels and subsequent scanner receipts stay fixed. An intervening level crossing, missing evidence or a funding boundary invalidates the alternative. Two separate exit tests use the original entry and require a failed TP1 after +1R with a protected stop, with or without adverse book pressure. Stress adds three seconds and five basis points to the alternative. No additional positions or released collateral are simulated.
3. An independent Python verifier reconciles the recording, decision time, policy, native costs, funding, fee waiver, receipt quantities, entry opportunities, shared depth, exit execution and damage to winners. It checks the recorded exit trigger prerequisites and fill clocks. The full trigger state machine runs in the JS replay. Best R uses sampled liquidation value after costs before the first native action. The observed peak cannot serve as an exit receipt. The TP1 fee comparison is calculated after the trade and assumes the whole quantity could sell or cover at TP1.
4. Each attempt includes hashes of the inputs and research code. A failed attempt records its failure stage. Only a COMPLETE manifest identifies a finished attempt. The registry retains individual outcomes, losing tests, exclusions and decisions. Review.html filters assignments and stop details locally. Use comparisons.csv for each replay's denominator, common.csv for the intersection, trades.csv for all closed controls and trials.csv for training and subsequent evaluation.
5. Selection ranks candidates on training data only after removing the best five-minute cluster. Positions spanning the cut remain outside both partitions. The controller checks actual stop counts, win rate, stressed net, winner damage, the existing evidence screen and reviewed releases. Historical data has no prospective continuity certification. This pipeline cannot self-approve a rule, edit Paper settings, unblock ML RSI or submit orders. A reviewed code release with prospective evidence is required.

A missing or unsupported trade fails reconciliation. An interrupted price path is still charged to the recorded account totals. It cannot earn paired performance credit. Empty timeframe cells mean no comparable trades.

```sh
node --no-warnings --test ops/eth-*.test.mjs
python3 -I ops/eth-entry-verify.py "$snapshot" "$attempt/replay.json"
```
