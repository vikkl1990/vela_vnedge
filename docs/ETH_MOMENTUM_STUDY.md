# ETH Paper momentum and entry execution

This local study holds the original scanner universe and signals fixed. It has no execution, settings, service or promotion path. Read it alongside [the exit study](ETH_EXIT_STUDY.md). Use the two programs separately because they model different order schedules.

## Reproduce a run

Use Node 24 and a private, new directory away from the engine. Keep raw controls and replay data private. Controls include source code and frozen policies. The snapshot reads the ETH Paper ledger in one read transaction. Use a sealed archive covering the controls, including positions entered before the review period.

```sh
set -eo pipefail
umask 077
d=/private/path/to/new-run
data=/private/path/to/data
python3 ops/eth-trial-snapshot.py "$data" "$d" --phase3
read first last <<< "$(python3 - "$d/controls.gz" <<'PY'
import gzip,json,sys
rows=json.load(gzip.open(sys.argv[1]))['positions']
print(min(p['entry_at'] for p in rows), max(p['exit_at'] or 0 for p in rows))
PY
)"
python3 ops/eth-exit-tape.py "$data/replay" "$first" "$last" > "$d/stream.gz"
node ops/eth-momentum-tape.mjs "$d/controls.gz" "$d/stream.gz" | gzip -1 > "$d/events.gz"
node ops/eth-momentum-study.mjs "$d/controls.gz" "$d/events.gz" > "$d/study.json"
node --test ops/eth-momentum.test.mjs
```

Use `--phase3-current` instead of `--phase3` for the coordinated generation alone. To check older captures without quotes, compile their original `tape.gz` in place of `stream.gz` and append `--extensions-only` to the study command. Only compare disjoint periods. Separate legacy and coordinated policies.

## Read the output

- The tape compiler binds the original compressed controls by SHA-256, reconciles resting volume, replays the depth recorder in memory, and retains up to 12 levels per side every second. Arrival order, gaps, duplicates and rejected trades are counted. The study requires both the matching header and the end marker.
- `cells` records the original net, execution clocks, exclusions and paired results. `summary` and `byPolicy` cover six partial variants. `extensions` holds individual TP3 follow-ups. `cells[].cost` holds a separate entry-only comparison. Never add variant deltas together. A missing result carries no profit credit.
- Original fills have priority. Each scenario shares its remaining prints and book volume. Scenarios run independently. Only the appropriate aggressor trading strictly through a price can supply a hypothetical resting fill. New market orders need a book at or after arrival on both clocks. Reloads and entry fallback also need a matching fresh quote. Depth breaks or more than three seconds without adequate depth stop the relevant comparison.
- The stress test adds three seconds of order latency and five basis points of adverse market pricing or extra resting trade-through. Historical booked legs retain their own clocks. Fees use the frozen fee schedule, taxes and waiver clock. Existing original funding is allocated pro rata. Follow-ups that cross a funding boundary are excluded.

## Aggressive alternatives

**Split and reload.** A funded automatic position originally allocating everything to TP3 gets 50% at TP1, 25% at TP2 and the whole-contract remainder at TP3. The unconditional, three-distinct-funded-scanner and 50 bp TP1-distance versions each run with and without reload. Agreement is counted when the position opens. It only influences the simulated exit. Incomplete ladders and native partials are excluded. The unmodified replay must reconcile to the ledger.

Once the TP1 slice fills, a pullback to 25% or less of the entry-to-TP1 distance followed by a distinct favorable print reclaiming 50% can reload that slice below TP1 in the direction of travel. The reload uses the worse side of fresh depth and quote plus modeled impact. It retains the leverage, original stop budget, margin bounds and maximum original quantity. Extra basis must be funded by realized proceeds. A new TP1 fill can arm a further cycle. No time-based re-entry cooldown is applied. At the first original market trigger or exit fill, the remaining quantity follows original instructions, repriced for size.

**TP3 continuation.** Measure up to half the original size, capped at the last maker delivery, beyond a recorded TP3 completion. TP4 and TP5 project one or two more TP2-to-TP3 spacings. The stop moves to TP2 or tighter after acknowledgement. TP4 and TP5 have 60-second deadlines. The other four tests use TP5 and 15 seconds. A time or stop trigger crosses the next eligible book after latency. The deadline is a trigger time, so a fill can occur later.

| Key | Condition |
| --- | --- |
| burst | All supported final maker deliveries |
| surge | An earlier same-side TP3 by another scanner in the preceding 15 seconds, excluding the same receipt time |
| lead | As above, with one original TP3 fill and a signal after entry early enough to cover stressed amendment latency before exchange execution |
| flow | Same lead time and single-fill requirement, with a favorable print between TP2 and TP3 and three distinct prior favorable print times. Prior 15-second aggressive volume on that side must be at least twice the opposite volume. |

These are conditional measurements. A delivered TP3 cannot be undone. The first four extensions assume a different resting allocation and do not establish that a live order could have been changed. Even the timing checks do not prove venue queue priority or simulate order amendments for non-TP3 outcomes. The overlap flag means a later recorded entry could compete with extended exposure.

**Entry execution.** For coordinated entries including open positions, benchmark a two-second passive join at the original arrival using the less aggressive of the same-side quote and book. Require both sources within one second, a strict trade-through with a print no more than one second old, and unallocated volume. After expiry, take only the remaining contracts from fresh depth and quote after latency. Stress applies to the passive trade-through threshold and the fallback delay and price. Record misses and partials. The benchmark reports signed execution savings after entry fees only. It keeps expensive outcomes visible, including those outside the original stop budget or margin bounds, in `inside=false`. It does not simulate subsequent exits or claim a feasible account return.

## Interpretation

Hardware latency, unobserved priority, shared portfolio margin, re-admission and the effects of changed positions on later signals remain unresolved. Treat simultaneous trades as correlated. Check earlier periods, remove the best minute and examine stressed results by scanner, frame, source and complete policy. The study cannot satisfy prospective evidence requirements or change any existing release decision.
