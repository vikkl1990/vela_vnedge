# ETH Paper timeframe calibration

This offline study asks two questions. Did another scanner signal before the entry decision? Would a later reversal on a different timeframe have improved the exit on that same position? All original entries remain eligible. The study cannot change a service, place orders or issue a release decision.

## Reproduce

Use Node 24. Follow the [momentum study](ETH_MOMENTUM_STUDY.md) to create a private directory with a frozen ETH Paper snapshot and the matching chronological events stream. Keep ledger rows, source code and raw signal files outside Git. Export entry events from a read-only copy of the same ledger while worker timings are retained. The exporter checks the ETH-only Paper profile.

```sh
set -eo pipefail
umask 077
d=/private/path/to/current-study
data=/private/path/to/data
# These epoch milliseconds describe the December review. Adjust for a new snapshot.
first=1797341000000
begin=1797528496595
cut=1797614896595
end=1797701296595
python3 ops/eth-timeframe-signals.py "$data" "$first" "$end" > "$d/signals.gz"
node ops/eth-timeframe-study.mjs train "$d/controls.gz" "$d/events.gz" "$d/signals.gz" "$begin" "$cut" > "$d/train.json"
node ops/eth-timeframe-study.mjs check "$d/controls.gz" "$d/events.gz" "$d/signals.gz" "$begin" "$cut" "$d/train.json" > "$d/check.json"
node --test ops/eth-timeframe.test.mjs
```

Start the signal slice at least 30 minutes before the earliest entry in either snapshot. End after the last native exit. Training uses coordinated positions closed from the review start until the split. Checking uses entries at or after that split. Positions already open at the split form a separate group. Manual exits, missing evidence and open trades stay out of both comparisons.

Two additional modes take the same arguments as `check`.

* `earlier` takes the earlier snapshot and its matched tape. It keeps legacy exits strictly before the current review. The signal file and the training plan stay the same. Earlier clocks are less complete and portfolio coordination differed.
* `book` takes an audit snapshot including the complete ETH account at cutoff, with `startEquity`, `end` and the `equity` series through that instant. The signal slice must end at that cutoff. This optional mode includes open controls separately, using the single ETH mark implied by reconciled account equity and remaining one-direction exposure. Those marks are never fills. The ordinary phase 3 snapshot lacks the equity series.

## Interpretation

The test uses original scanner and policy identities. Entry context excludes the owner. `prior` uses the latest closed bars immediately before the native close. `context` uses signals available strictly before the logged native decision. `afterBatch` audits arrivals up to 30 seconds later and can include future information. It never participates in a rule. Aligned, opposed and neutral describe the majority of the available valid alerts. Correlated signals are not independent observations.

For new reversal cues the program requires a closed, aligned bar after entry, a directional alert with a valid stop, and an assigned ETH pair. It takes the later of logged signal and delivery times where both exist. Clock completeness is recorded. Repeated authors get one vote per bar. Conflicting notifications from one scanner cancel its vote. The live admission outcome does not decide an alert's direction.

| Test | First cue after the actual fill |
| --- | --- |
| Single frame | Two distinct scanners opposing the position on the latest closed bar, with a majority among reports received so far |
| Two frames | Opposing majorities on both latest closed bars and different scanners supporting them |
| Own faster or higher | Original scanner opposes its own position on a strictly faster or slower frame |
| Additional adverse-price test | Both reference prices at the first qualifying cue are adverse relative to the original fill. Otherwise the original exit stays in force. This exploratory test follows the first historical comparison and is excluded from calibration. |

A valid cue starts an alternative market exit. The first native intent or actual exit fill takes priority during latency. Up to the cue the actual ledger is authoritative, including funding. The candidate depends on logged signals, so uninterrupted replay depth is needed for pricing from the cue through settlement. Original volume is reserved before competing hypothetical positions share each book. Require full available quantity and a fresh exchange and receipt timestamp at or after arrival. Stress adds three seconds to the frozen latency and five basis points adverse pricing. Each variant uses fill fees, waiver eligibility and funding through its own exit. Missing execution evidence excludes the pair. Superseding a stop does not imply a winning trade.

The research selector ranks twelve candidates on the smaller of base and stressed gains after dropping the strongest five-minute cue bucket from each. It requires ten changed exits, three buckets and no pricing failures on the fitting sample. It keeps the original rule if no score is positive. These are research heuristics. Existing promotion requirements remain separate. The same ranking is also run by entry frame. Neither the global nor per-frame check reselects on the later data.

The book audit counts rejected signals where every observed opposite position would already have exited. It requires the named blocking position to be present. It does not award new trades or infer admission, capital, reservation clearance or fills. Fixed-entry results cannot establish future portfolio profit.

For background, [TradingView explains how higher-timeframe values can change before a close](https://www.tradingview.com/pine-script-docs/concepts/repainting/). [Scikit-learn describes chronological validation](https://scikit-learn.org/stable/modules/generated/sklearn.model_selection.TimeSeriesSplit.html). This implementation splits by wall clock and purges positions spanning the boundary.
