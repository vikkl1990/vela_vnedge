# ETH Paper scanner review

Review date 22 December 2026. The [WillyAlgoTrader catalogue](https://www.tradingview.com/u/WillyAlgoTrader/#published-scripts) supplies descriptions and open Pine where available. [Zeiierman's publications](https://www.tradingview.com/u/Zeiierman/#published-scripts) supply chart studies. [The Bolby post](https://x.com/bolbyxx/status/2135010433786654902) motivates separate entry diagnostics and a scale-out experiment. None supplies evidence of a fill on this account.

## Scope and boundaries

The Willy board has 52 publications, including a removed Wyckoff study and two restricted studies. Each has a role, a directional interpretation and a timing note. A level on the tick monitor is a reference. A trigger requires a script event, an applicable reader and an assigned policy. No reader may treat a simulated pending order or a drawn historical pivot as a Paper receipt. ICT Structure and Harmonic Gartley are disabled new readers. The latter produced no trade alert in this sample and was tested with explicit event fixtures. Undertow, Gold 1H and the five separate revisions have information-only output.

The five added Zeiierman studies are Aperture Profile, Volume Reclaim Nodes, Volumetric Fair Value Block, Higher Timeframe Trend Frontier and Rolling Candle Profile. Add them from the Vela chart or the ETH desk. Their selection is local to the view. They share the chart timeframe and stay separate from the scanner selection used to look up fills. Higher-timeframe data, backfilled pivots, historical profile drawings and provisional breakouts can change. These studies have no execution authority. Keep the original attribution and licence notices with the downloaded sources. The additions from Zeiierman use CC BY-NC-SA 4.0.

A private import verifies the public source type, revision and full-body digest. The importer refuses a nonempty library and never replaces an installed policy. Vela reads the normal data directory on startup. For an isolated test use a fresh directory as shown below. The source snapshots stay outside Git.

## Reproduction

Use the same private inputs as [the twelve-model study](ETH_POLICY12.md). WORK holds the validated ledger, supplement, controls and events. CACHE holds the two public catalogue snapshots named WillyAlgoTrader-list.json and Zeiierman-list.json, the reviewed descriptions indexed by publication ID under descriptions, and candles.gz with ETHUSD candle_closed records in receipt order. OUT is an empty private report directory. CUTOFF is the exclusive receipt time in Unix milliseconds. The tested cutoff was 1797906600000. The importer can also take CACHE as a second argument if the pinned public response files are available there.

```sh
set -eo pipefail
umask 077
mkdir -p "$OUT"
export VNEDGE_DATA_DIR="$(mktemp -d)"
node ops/eth-author-library.mjs "$VNEDGE_DATA_DIR"
node ops/eth-author-run.mjs "$CACHE" "$OUT" "$CUTOFF"
node ops/eth-playbook.mjs "$WORK" "$CACHE/candles.gz" "$OUT"
node ops/eth-author-report.mjs "$CACHE" "$OUT"
python3 ops/eth-author-report.py "$OUT"
node --test ops/eth-author.test.mjs
```

The run matrix counts each source or variant once per timeframe. A run can complete without alerts. Higher-timeframe requests may fetch additional history. This matrix tests compatibility, and does not establish repaint safety or profitability. A daily-only study, an unsupported data request and a runtime failure each retain their own reason. A held script is never counted as a pass. A new fingerprint starts a separate certification history. The previous runtime and hashes remain linked in the migration file.

## Entry and exit research

The three tags are explicit interpretations for measurement. Each uses 35 consecutive sealed candles received before the decision, reflected for shorts. Confirmation requires a directional close with a rejection wick, an engulfing body or a break of the prior high or low. The tags can overlap.

- Break and retest uses a close through the prior 20-bar boundary and a hold of that boundary on the next candle.
- Sweep and reclaim requires a breach of a 20-bar extreme and a close back inside.
- A first pullback requires five prior candles clear of a sloping EMA21 before a test and reclaim.

A higher-frame EMA comparison is blank without timely data or above 30m. The stop reference is 0.4 ATR14 beyond the two-bar extreme. Room uses the nearest confirmed opposing pivot. They are diagnostics only. There is no extra ATR, fee or direction gate. Unfilled or open signals have no realized result.

The exit experiment uses existing TP1, TP2 and TP3 with 40%, 40% and the remaining whole contracts. The original stop, amendments and final exit remain active. No break-even amendment is invented. The comparison requires an original TP3-only ladder, no earlier partial exit and a fully priced continuous path to the first original action. Verified print volume already consumed is unavailable. Candidate clips share remaining volume, require an eligible trade strictly through the level and respect latency. Stress adds 3 seconds and 5 basis points of trade-through to new clips. Funding, fees, waivers and residual depth follow the same replay code as the original controls. 43 paths had interrupted depth and eight other ladders were ineligible. Counts and WR for the matched subset use the same denominator on both sides.

No changes to allocation, entry frequency, fee rules, ML RSI, risk caps, trade history or deployment are part of this review.
