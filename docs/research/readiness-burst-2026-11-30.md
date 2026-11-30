# Readiness after removing the burst throttle

The global burst-window change from 120 seconds to zero changed full account policy IDs, while strategy IDs stayed unchanged. Strict account readiness therefore excluded old trades. An immediate cached learning response still displayed 227; a subsequent uncached response showed zero. No trades or policies were deleted.

The readiness-only comparison temporarily restores the previous positive burst window in a clone of the current policy. This is a comparison baseline, not blanket equivalence: remaining terms must match exactly or pass existing capacity, unrelated-cell, same-size or execution-replay checks. Only removal to zero qualifies; partial reductions, tightening, invalid/adopted provenance and unrelated policy changes fail closed. No policy, trade, result or replay receipt is rewritten. Promotion and leverage evidence remain separate.

Read-only VM audit at 17:17 UTC on 30 November found 230 eligible account trades under both the reconstructed previous policy and candidate compatibility logic. All 230 matched the remaining execution terms exactly. 229 had closed before the change boundary; the old UI count was 227 and its exact ID set was not saved, so the cached count is not an exact historical cohort manifest. 684 eligible rows with different execution models and 71 with other changed policies remained excluded. Existing quarantine, scope, outcome and 30-day-window exclusions also remain in force.

The UI labels these as burst-removal compatible, separately from exact matches. This history does not measure extra opportunities admitted without the throttle or establish whole-portfolio profitability at higher concurrency. All existing readiness thresholds and live activation requirements remain in force.

Validation includes retained winners and losers, quarantine and experiment isolation, immutable journal/config snapshots, rejected changes to source/reader/fees/risk/ML, missing and changed execution receipts, and receipt invalidation after a ledger correction. Desktop and phone tests check the displayed reconciliation. Five committed financial replay baselines remain unchanged.
