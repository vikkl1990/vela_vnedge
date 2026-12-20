# Independent ETH Paper exit study

This research tests one exit at a time using recorded ETHUSD Paper positions. It cannot submit orders or release policies. The entry, side, original protection, size and funding history belong to the recorded position. An alternative exit never needs an opposing signal, creates a replacement position or reuses margin.

## Run locally

Use Node 24 and private directories outside version control. For each directory use the current coordinated-depth snapshot from `ops/eth-trial-snapshot.py --phase3-current` and its matching normalized `events.gz` from `ops/eth-momentum-tape.mjs`. The latter expects checksum-verified ETH execution depth and quotes from `ops/eth-exit-tape.py`. Pass directories in order. Every position must occur exactly once. Keep any later settlement for a previously open trade in a fresh single snapshot spanning the whole life of that position.

```sh
umask 077
node --test server/src/research/ethStaleExit.test.ts ops/eth-stale-study.test.mjs
node ops/eth-stale-study.mjs "$PRIVATE_DIR" > "$PRIVATE_DIR/stale.json"
```

## Interpret the results

Age starts at the entry fill. Every rule requires two consecutive fresh, distinct books with executable size on the safe side of the active stop. An interruption resets the high and the confirmation state. A previous native intent or partial exit takes priority, including during latency. The variants are independent.

| Rule | Condition |
| --- | --- |
| 1h, 4h, 12h | Reach the elapsed time limit |
| 12-bars | Reach 12 times the scanner timeframe, with a one-hour minimum |
| stalled-loss | After one hour, estimated net is negative and no new high has been observed for 30 minutes |
| giveback | After one hour and 30 minutes without a new high, estimated net is positive and at most half its high. The high must reach 0.25 of initial dollar risk |

The high refers to the estimated net proceeds of a full exit after fees and accrued funding, using the executable side of the book. Each modeled order uses the original latency, fee schedule and waiver eligibility. The stressed order has an additional three seconds of latency and five basis points of adverse price movement. Both runs reserve recorded liquidity and account for other simultaneous orders in the same scenario.

`rows` contains the original controls and simulated exit receipts. Open positions appear there for inspection only. `all`, `frames`, `direction`, `byDay` (UTC), and `scanners` are descriptive summaries. Only `exact` separates scanner, timeframe, direction, source version and policy together. Net and fee totals cover paired completed controls including unchanged trades. Fields beginning with `triggered` cover only changed exits. The change is candidate minus recorded net, in USD. A cut winner earns less than its positive recorded net. A lost winner finishes at or below zero. Foregone dollars include losses beyond zero. Missing fills in either run exclude the pair and reduce coverage.

The study uses one-second sampled historical depth. It cannot certify continuous tick evidence. The existing research screen always receives this limitation, and no result authorizes execution. Preserve the full input window, including unclosed positions, and validate on independent future days before considering any override to scanner exits.
