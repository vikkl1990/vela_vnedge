# ETH Paper exit study

Phase 3 compares the same ETHUSD Paper entries under seven exit rules. Every result is advisory. The program has no order, promotion, config-write or restart path. A green row is a reason to collect prospective evidence.

## Running the study

Use Node 24 and an ETH-only Paper profile. The snapshot reads the Paper ledger in a single read transaction and closes it before scanning sealed replay segments. Use an absolute path to a private directory that does not yet exist. Keep the snapshot private because controls include frozen policies and scanner sources.

```sh
umask 077
d=/private/path/to/a-new-run
python3 ops/eth-trial-snapshot.py /path/to/data "$d" --phase3
node ops/eth-exit-study.mjs "$d/controls.gz" "$d/tape.gz" > "$d/result.json"
node ops/eth-retreat-replay.mjs "$d/controls.gz" "$d/tape.gz" > "$d/retreat.json"
node ops/eth-exit-report.mjs "$d" > "$d/summary.json"
node --test ops/eth-exit-study.test.mjs
```

Use `--phase3-current` to isolate coordinated-depth-v1 entries. If the most recent exit is still in an unsealed segment, retry with a new directory after sealing. Run the two CPU-heavy replays away from the engine. Use one immutable directory per run. A later directory can follow the first in the report command to update open positions. A repeated closed control or changed identity aborts the merge.

## Reading results

- `rows` separates scanner, timeframe, complete policy ID, source and rule. Empty assigned pairs stay visible. `controls` contains per-position results, excluded observations, recorded observer states and simulated receipts. Exclusions remain in the automatic-close denominator. Manual exits, open positions and ledger failures never become comparison profits.
- Each comparison holds the entry, quantity, native protections and original exit instructions fixed. It measures the change on those trades only. It cannot establish P&L from changed re-entry opportunities or portfolio margin reuse. Dollar sums include funding and actual entry fees. Fill fees use the frozen tax and waiver rules.
- Original orders, quotes, price walks, target allocations, positions and frozen policy hashes must reconcile. Earlier controls are labeled separately. `postArrivalExits` additionally excludes controls whose market exit book was formed before order arrival. This sensitivity check still includes resting exits. Its mix can favor target winners. Older entry clocks cannot be certified retroactively.
- The replay uses one ordered ETH depth and trade feed. Sequence or checksum failures invalidate depth until a valid book returns. The guards require fresh full-size executable books and reject gaps beyond three seconds. No bar high, recorded peak or signal price is treated as a fill.

## Rules

| Rule | Candidate | Stress |
| --- | --- | --- |
| retreat15, retreat25, retreat35 | Existing frozen net-retreat profiles starting at 0.15R, 0.25R or 0.35R and below 0.50R. Spread, giveback, pressure, time and distinct book requirements stay in force. | Existing paired delayed exit with 3 more seconds and 5 basis points adverse slippage. |
| be25, be50 | Arm on a 1-second executable net reading of 0.25R or 0.50R. Solve for whole-trade net zero on remaining quantity, including realized proceeds, funding, paid fees and expected taker fee at the earliest fill. Round toward profit to the ETH $0.05 tick. Only tighten after acknowledgement. Require a fresh crossing print and a later executable book with both clocks after arrival. | Three seconds extra market latency and 5 basis points adverse slippage. A stop can still realize a loss. |
| thirds | Move unassigned TP3 contracts to reach equal thirds at published TP1 and TP2. Whole-contract remainders stay at TP3. | Extra legs must wait three seconds from entry and trade through by more than 5 basis points. |
| halfRunner | Move half the original TP3 quantity, rounded down, to TP1. Preserve existing partial legs. | Same placement and trade-through stress as thirds. |

Resting tests reserve original print allocations before sharing surplus by entry time and ID. They require the matching aggressive side and strict trade-through. Other scanner notifications and any unobserved queue priority remain unknown. The comparison stops allocating extra legs at the first TP3 fill or market intent. The remaining quantity uses the witnessed original targets or a new depth walk at the original market exit. Existing market TP1/TP2 instructions and coupled stop changes are excluded. Original and simulated market orders compete for observed depth within each alternative. The two partial tests do not remove a stop on the remainder. A profitable partial can reduce the loss or turn total net positive.

## Decision

The existing retreat review screen is retained as an additional veto. It requires at least 50 controls, 20 paired triggers, 90% coverage and 14 entry days for each identity, plus the existing stress, time split, concentration, profitability, stop and winner checks. Historical replay cannot supply prospective continuity. The study always reports hold and cannot release any rule to the bot. Confirm prospective matched evidence and existing Paper gates separately before any future rollout.
