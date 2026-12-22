# ETH Paper model study

This offline workflow reads a sealed ETH Paper interval. It has no order or config writer. Run from the ETH workspace with Node 24, Python 3.10+ and a private working directory. Never commit raw ledgers, tape or reports.

1. Export a single fixed historical window using `ops/eth-margin-snapshot.py`, `ops/eth-reversal-snapshot.py`, and `ops/eth-combined-snapshot.py DATA START END --five`. Use the same data directory and millisecond boundaries for all three. Redirect compressed output into ledger.gz, supplement.gz and controls.gz. Capture tape.gz with `ops/eth-exit-tape.py` starting five minutes earlier.
2. Set WORK to that private directory, OUT to a second local directory and SPLIT to the preselected first test decision time in UTC milliseconds. Stop on any failure.

```bash
set -eo pipefail
umask 077
export PYTHONPATH=ops PYTHONDONTWRITEBYTECODE=1
node ops/eth-momentum-tape.mjs "$WORK/controls.gz" "$WORK/tape.gz" --from-window --through-cutoff | gzip -1 > "$WORK/events.gz"
node ops/eth-policy12.mjs extract "$WORK"
python3 -m eth_quant.policy "$WORK" "$SPLIT"
node ops/eth-policy12.mjs report "$WORK" "$OUT"
python3 -m eth_quant.policy_report "$OUT"
node --test ops/eth-policy12.test.mjs
python3 -m unittest eth_quant.test_models eth_quant.test_policy
```

To include recent Paper receipts, export a separate live snapshot with `ops/eth-combined-snapshot.py DATA START --live`, run `node ops/eth-five-live.mjs "$WORK/live.gz" "$SINCE" "$OUT/live-fills.csv"` and rebuild the HTML. Count each closed position once, even if several TP fills reference its final net.

## What is measured

- The market layer combines Roll spread with an availability flag, Theil–Sen slope, z-score, queue imbalance, Parkinson volatility, quoted spread and momentum. Each frame has its own logistic model and a standardized 250-neighbor vote. Isotonic calibration uses the next 360 completed outcomes. Purge overlapping targets between stages. Direction is conditional on a nonflat midpoint move over that frame. Within-stage labels overlap, so sample counts do not imply independent bets.
- At two-hour boundaries, only completed, previously scored market observations with verified Paper outcomes contribute to the trade estimates. The final split freezes both fitting and threshold adaptation. A similarity-weighted distribution borrows trades across policies using stop distance, side, frame, market probability and regime, with greater weight for the same policy. The small sample warmup is diagnostic only.
- The first target is a TP fill before any other reduction. A reversal requires a peak at or above 0.25R and a later net value at or below zero. Peak net R uses observed residual depth, actual partial fills and funding plus estimated exit fees. Missing paths contribute to neither path target. Expected value uses gross returns including funding minus paid fees once. Fractional Kelly, expected shortfall and an adaptive threshold affect ranking only. No score can increase exposure.
- Rank compares the prior second of observed requests at the decision clock. Under contention a lower-ranked, vulnerable trade gets earlier protection. Scanner entries are fixed. No hypothetical replacement fill or return is credited. A reversal requires two deteriorating executable prices and midpoints over at least two seconds. Check the first post-latency depth with shared consumption in base and stressed conditions. The secondary runner rule was derived after viewing the primary result and remains exploratory.
- The main CSV includes every configured pair of scanner and timeframe with both sides. Open positions and capacity rejections are never wins or losses. Blank values mean no evaluable sample. Incomplete pairs are counted separately. The release report applies the existing retreat review independently by scanner, direction, frame, source, policy and execution model. It cannot enable a policy. A change to actual capital routing would also require a full account replay.
