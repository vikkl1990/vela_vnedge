# Prospective scanner profit protection below 0.5R

These are fixed hypotheses for advisory comparison, not paper exit changes or profit claims. Existing generic observed results suggest further study but do not certify these new thresholds: observations are sparse, some families lack covered controls, source/policy cohorts differ and some earlier exits cut winners. Historical checkpoint snapshots cannot reconstruct an unrecorded intrabar decision.

## Frozen hypotheses

| Scanner | Minimum executable net peak | Minimum giveback | Minimum remaining net | Confirmation | Additional condition |
| --- | --- | --- | --- | --- | --- |
| Trend Impulse | 0.25R | max(0.10R, 45% of peak) | 0.06R | 5 seconds / 3 books | Adverse depth |
| SuperTrend Cluster | 0.25R | max(0.10R, 45% of peak) | 0.06R | 5 seconds / 3 books | Adverse depth and confirmed flow |
| AI Predictive Flow | 0.20R | max(0.08R, 40% of peak) | 0.05R | 3 seconds / 3 books | Adverse depth and confirmed flow |
| Standard Error Bands | 0.20R | max(0.08R, 40% of peak) | 0.05R | 5 seconds / 3 books | Adverse depth |
| Fisher Williams %R divergence | 0.15R | max(0.06R, 35% of peak) | 0.04R | 5 seconds / 3 books | Adverse depth |

Peak must also exceed four spreads, giveback and remaining net two spreads. Adverse signed 10bps depth imbalance is at most -0.25 for the first two and -0.20 for the others. Flow-required families use the existing covered aggressor-flow test, not inferred volume. An armed trail, pending protective exit, stop or liquidation takes precedence. No candidate triggers after its observed net peak reaches 0.5R. Recovering executable prices reset confirmation.

## Inputs and execution

Use only new actual paper or ordinary-shadow trades after each rule's persisted activation time. Paper controls are observed only in paper execution mode. Keep control books separate; research plans, baskets, maker-model entries, adopted policies and incomplete entry proof remain excluded. Exact saved entry quote/depth must reproduce the fill under its frozen costs. Continuous observations may have no gap exceeding three seconds; unavailable depth cannot supply a price or confirmation.

Candidates reuse the existing advisory depth-exit path: frozen policy latency, fresh post-arrival depth, partial quantity conservation, no repeated use of the same book, all cash fees/tax and applicable funding. A separate stress arm adds three seconds and five basis points. An actual exit before candidate completion censors the trial. Missing or interrupted evidence remains unavailable, including after restart. No old trade or missed trigger is reconstructed.

The actual trade continues unchanged. Candidate rows have `promotion_eligible=0`. No entry, stop amendment, close, risk setter, copied trade or exchange instruction is issued. Existing generic study identities and scope remain unchanged. New scanner rule IDs bind the frozen profile and producer source; each result group retains scanner, market, timeframe, source, policy and control book. A changed candidate starts a new record rather than inheriting its old record.

## Evaluation and operations

Trade health → What-if exits displays the five profiles, covered/unavailable controls, normal and stressed net results, SL counts, loss counts and winners cut or lost. Include unchanged controls so a rule is not credited only for selected triggers. Shadow dollar figures are normalized to frozen executable size, not account cash. Separate prospective dates and policy/source cohorts before drawing conclusions; a lower count of labelled SLs alone is insufficient.

Promotion is not implemented here. Consider any future paper proposal only after complete prospective comparisons demonstrate improved net profit, fewer SLs/losses and acceptable winner damage under the existing evidence requirements, including realistic stressed execution and later-date evaluation. Quiet or missing data is not proof of zero opportunity or positive performance.

The observer yields every eight controls, adds no Pine runs or subscriptions beyond the existing monitored pairs, and reuses indexed journal tables rather than another execution ledger. API views and candidate controls remain read-only. Deployment must preserve the complete configuration hash and held policies, replay parity and runtime/evidence identities; verify natural scans and actual fills after restart.

Vela executes Pine in the browser for plots and chart-versus-journal diagnostics. Server PineTS, readers and the paper engine run the trade path independently. Chart appearance does not establish executable fills or qualify candidate evidence.
