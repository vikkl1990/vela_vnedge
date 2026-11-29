# Fisher filtered-cross reader

The legacy Fisher Williams %R source genuinely crosses very often. Its density failures do not establish that its
reader repeated a persistent state. Keep the 10% training-entry-density screen unchanged and describe a failure
as high entry density, without diagnosing every failure as a state-reading bug.

The already imported `fisher-wpr-upstream-v2` source introduces recursive scaling, an EMA trigger, recent-zone and
zero-side filters, alternation and minimum cross spacing. Its `buySig` / `sellSig` also require a confirmed bar.
`fisher-wpr-filtered-cross-v1` is a disabled, source-pinned opt-in variant of that source, with a separate reading
identity. It accepts exactly `Fisher Buy Cross` and `Fisher Sell Cross` conditions. Its four divergence conditions
are information at their confirmation bar; pivot labels drawn five bars back do not become entries. Shapes,
oscillator ordinates, arbitrary alerts and unknown titles cannot supply orders, prices, stops or targets.

This author supplies no stop or profit-target lifecycle. The new contract explicitly retains ATR entry protection
and the existing `both` exit policy. It does not claim those bot exits are native author exits. Legacy and existing
updated-reader IDs, their evidence and held policies remain unchanged. The new reader agrees with the existing
updated reader's entry times/directions on the owned ETH fixture; the improvement in density comes from the
updated author's filters, not a newly discovered profitable parsing rule.

Review the exact pinned repository sources (`5eYf4t8I.pine`, `fisher-wpr-upstream-v2.pine`), attributed to crypto-search
and linked to https://www.tradingview.com/script/5eYf4t8I/. The author page could not be retrieved during this review;
this is not a claim of a fresh publication update. No third-party source is modified or newly copied.

## Qualification

Screen the predeclared BTC, ETH, SOL, DOGE, INIT, PARTI, ARIA and ZEC markets at 15m, 1h and 4h, with author defaults,
the current bot's policy, product fees, recorded market crossing costs, holdout, stress and density rules.
The unchanged command-line incubator is the screen authority. Captured candles and sub-candles are research inputs,
not historical tick/queue proof. The screen still uses its existing close-entry and sub-candle fill model; do not
present a favourable screen as executable profit at a $1,000 account size. Report R and training/holdout separately.

Only passing cells may enter the ordinary forward shadow pipeline. A screen does not authorize paper copying,
promotion, a changed risk limit, reconstructed old paper fills, or inheritance of the legacy Fisher protection
study. If none passes, keep this reader disabled and admit zero cells. Retired legacy cells remain retired.

Regression checks cover exact signal channels, confirmation timestamps, duplicate/receipt windows, entry allow-lists,
source/configuration guards, distinct identities, no oscillator-price contamination, actual Pine outputs and causal
prefix agreement. The shared runtime/evidence source hashes and five financial replay baselines must remain intact.
