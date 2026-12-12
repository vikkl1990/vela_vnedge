# VNEdge Server API (contract)

Base URL: `http://localhost:8787` (configurable via `PORT`). All responses are JSON.
The server also serves the built dashboard from `/` (files in `dashboard/dist`).

Time values are **epoch milliseconds** unless the field name ends in `Sec`.
Prices are numbers in USD. `side` is `"long" | "short"`. Timeframes use Delta
resolution strings: `1m 3m 5m 15m 30m 1h 2h 4h 6h 1d`.

## Health / config

`GET /api/health`
```json
{ "status": "ok", "uptimeSec": 123, "mode": "paper", "now": 1789902184652,
  "feed": { "connected": true, "lastTickAt": 1789902184652, "subscriptions": ["BTCUSD:15m","BTCUSD:1m"] },
  "scanners": { "total": 42, "runnable": 36, "enabled": 30 },
  "worker": { "size": 4, "queued": 0, "busy": 1 },
  "lastError": null,
  "signalRecovery": { "pending": 0, "oldest": null, "failed": 0, "recent": [] },
  "integrity": { "gapsFound": 2, "gapsFilled": 2, "gapsUnfillable": 0, "barsBackfilled": 2, "backfillErrors": 0,
                 "driftMs": 412, "driftCheckedAt": 1789902184652, "driftWarnings": 0, "delisted": [], "tickSizeChanges": 0,
                 "symbolsCheckedAt": 1789902184652, "lastEvent": { "at": 1, "type": "gap-filled", "symbol": "BTCUSD", "tf": "15m", "filled": 2, "detail": "…" } },
  "alerts": { "configured": true, "channel": "telegram", "sent": 3, "suppressed": 0, "failed": 0,
              "lastSent": { "at": 1, "key": "feed.disconnected", "text": "…", "delivered": true }, "active": [] },
  "ops": { "backup": { "dir": "…/data/backups", "lastAt": 1, "lastFile": "…", "lastBytes": 86016, "lastMs": 2, "lastError": null, "count": 1, "failures": 0, "nextAt": 1, "running": false },
           "log": { "file": "…/data/logs/vnedge.log", "bytes": 1223, "rotations": 0, "writeErrors": 0, "format": "text" },
           "db": { "bytes": 245760, "errors": 0, "lastError": null },
           "workers": { "spawns": 4, "respawns": 0, "respawnsLast5m": 0 },
           "monitor": { "feedDownSince": null, "queueDeepSince": null, "equityPeak": 100000, "drawdownPct": 0, "dbErrorsSeen": 0, "diskFreeMb": 210000, "lastEvalAt": 1, "lastSummaryDay": null, "evaluations": 12 },
           "shuttingDown": false } }
```
`candles` entries carry `lastBarTime`, `lastClosedAt` and `loadedAt` (ms) for staleness checks. `integrity.driftMs` is local clock minus exchange time (positive = local clock ahead).

`signalRecovery` describes unfinished account decisions saved before asynchronous preparation.
`oldest` is the oldest pending receipt time (ms); `failed` counts pending receipts with a retry
error. `recent` contains up to ten oldest pending rows with `signal_id`, `kind`, `received_at`,
`attempts`, `last_error`, `scanner_id`, `symbol` and `tf`. Signals initially have action
`received:awaiting decision`; completion updates the signal and paper mutations atomically.
Automatic recovery runs only in paper mode. Failed receipts or pending work older than 30 seconds
also appear in `attention` with key `signal-recovery` and link `/signals`.

`GET /api/config` → current config (shape below). `PUT /api/config` with a partial
object merges and persists it; returns the full config. Changing `symbols`/`timeframes`
re-subscribes the feed and re-warms scanners.
```json
{ "symbols": ["BTCUSD", "ETHUSD"],
  "universe": { "mode": "list", "top": 20, "exclude": [] },   // list | top | all; GET adds "resolvedSymbols"
  "timeframes": ["15m"],
  "historyBars": 1000,
  "paper": { "initialEquity": 100000, "riskPerTradePct": 1, "maxLeverage": 10,
             "sizingMode": "risk", "minLeverage": 5, "liquidation": true, "maintenanceMarginPct": 0.5,
             "feeRatePct": 0.05, "makerFeeRatePct": 0.02, "slippageBps": 2, "tpSplit": [0.4, 0.3, 0.3],
             "breakEvenAfterTp1": true, "allowReversal": true, "fallbackAtrSl": 1.5,
             "fallbackRR": [1, 2, 3], "maxOpenPositions": 20,
             "maxStopLossPct": 2, "maxSignalAgeSec": 90,
             "fillSource": "candles", "limitFill": "through", "depthUsdPerBp": 0, "latencyMs": 1500, "tapeFallbackMs": 5000, "fundingCharges": true },
  "execution": { "mode": "paper", "bracket": true, "reconcileSec": 60, "allowProduction": false },   // paper | dry-run | testnet
  "risk": { "enabled": true, "maxDailyLossPct": 15, "maxWeeklyLossPct": 30, "closeAllOnKill": false, "maxPositionsTotal": 8, "maxPositionsPerSymbol": 2,
            "maxBetaExposurePct": 0, "corrBars": 20, "cooldownAfterLosses": 0, "cooldownMinutes": 120, "ddScale": [{ "ddPct": 10, "leverageMult": 0.5 }],
            "perScannerMaxPositions": 4, "perScannerDailyLossPct": 0, "regime": { "enabled": true, "minAtrPct": 0.30, "noWeekend": true, "exempt": [] } },
  "autoTune": { "enabled": true, "minTrades": 3, "minProfitFactor": 1, "intervalHours": 6,
                "oos": { "enabled": false, "minTrades": 10, "minProfitFactor": 1.1, "minPositiveWeeks": 2 },   // walk-forward OOS gate
                "tuneTimeframes": false },                                                                   // also tune per-scanner timeframe lists
  "validation": {
    "history":     { "enabled": true, "days": 60, "chunkBars": 4000, "delayMs": 250, "backtestBars": 0 },  // SQLite candle cache; backtestBars > historyBars = deeper warm backtests
    "walkForward": { "days": 60, "trainDays": 10, "testDays": 3, "stepDays": 1, "autoRun": false },
    "consensus":   { "enabled": false, "minScanners": 2, "windowBars": 1 },
    "shadow":      { "enabled": true, "minProb": 0.55 } },
  "scanners": { "<scannerId>": { "enabled": true, "symbols": null, "timeframes": null, "exitMode": "both",
                                 "rule": null,                      // "trailing" | "oscillator" | null (generic derivation rule)
                                 "inputs": { "maLenInput": 34 } } } }
             "fallbackRR": [1, 2, 3], "maxOpenPositions": 20 },
  "execution": { "mode": "paper" },
  "ops": { "backupHourUtc": 2, "backupKeepDays": 14, "logMaxBytes": 10485760, "logMaxFiles": 5, "queueDepthAlert": 200, "diskLowMb": 500, "driftWarnMs": 2000, "shutdownTimeoutMs": 20000 },
  "alerts": { "telegram": { "botToken": "", "chatId": "" }, "drawdownPct": 10, "onTrade": false, "dailySummaryHourUtc": 0, "repeatMinutes": 60, "maxPerHour": 30 },
  "scanners": { "<scannerId>": { "enabled": true, "symbols": null, "timeframes": null, "exitMode": "both" } } }
```
`alerts.telegram` is returned as stored; set `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` in the environment instead to keep the token out of the config file and this endpoint.

## Markets & candles

`GET /api/markets` → `[{ "symbol": "BTCUSD", "description": "Bitcoin Perpetual", "tickSize": 0.5, "contractValue": 0.001, "markPrice": 80273.5, "change24hPct": -1.2 }]`

`GET /api/candles?symbol=BTCUSD&tf=15m&limit=1000&from=<ms>&to=<ms>` → ascending
`[{ "time": 1789901100000, "open": 1, "high": 1, "low": 1, "close": 1, "volume": 1 }]`
(the last bar is the forming bar). `from`/`to` optional; `limit` default 1000, max 4000.

`GET /api/ticker?symbol=BTCUSD` → `{ "symbol": "BTCUSD", "price": 80273.5, "markPrice": 80273.5, "time": 1789902184652 }`

## Scanners

`GET /api/scanners` →
```json
[{ "id": "reactive-trail-system", "name": "Reactive Trail System", "file": "73fIFFEV-Reactive-Trail-System-WillyAlgoTrader.pine",
   "url": "https://in.tradingview.com/script/...", "status": "ok", "reason": null,
   "enabled": true, "overlay": true, "pineVersion": "6", "lines": 1128,
   "symbols": ["BTCUSD","ETHUSD"], "timeframes": ["15m"], "exitMode": "both",
   "lastRun": { "at": 1789902184652, "ms": 612, "symbol": "BTCUSD", "tf": "15m", "error": null },
   "stats": { "signals": 12, "trades": 9, "open": 1, "wins": 5, "losses": 4, "winRatePct": 55.6,
              "pnl": 812.4, "pnlPct": 0.81, "avgR": 0.42, "profitFactor": 1.6, "maxDrawdownPct": 1.2,
              "backtest": { "trades": 40, "winRatePct": 48, "pnl": 1200, "profitFactor": 1.3 } } }]
```
`status` is `"ok" | "incompatible" | "unavailable"`; only `ok` scanners can be enabled.

`POST /api/scanners/:id` body `{ "enabled": true, "symbols": ["BTCUSD"], "timeframes": ["15m"], "exitMode": "levels", "hidden": false }` (all optional; `hidden: true` also disables) → updated scanner. Scanner objects carry `hidden`; the dashboard lists hidden ones only behind a "show removed" toggle.

`POST /api/scanners/auto-tune` body `{ "minTrades": 3, "minProfitFactor": 1 }` → restricts every enabled scanner to the symbols where its backtest is profitable (pnl > 0, PF ≥ min, trades ≥ min); scanners with no qualifying symbol are disabled. With Incubator enabled this is advisory and writes no allocations; otherwise it applies the legacy rule. Returns `{ applied, tuned, disabled, report: [{ id, name, before, after, disabled, dropped: [{symbol, trades, pnl}] }] }`. Report entries also carry `rule`, `provisional`, `beforeTimeframes`, `afterTimeframes` and `decisions` (see `POST /api/validation/auto-tune`, which is the OOS-aware form).

`GET /api/scanners/:id/inputs` → the script's `input.*` declarations and the current overrides:
```json
{ "id": "reactive-trail-system", "name": "...", "overrides": { "maLenInput": 34 }, "errors": [],
  "declarations": [{ "name": "maLenInput", "title": "Baseline Length", "type": "int", "default": 21, "min": 5, "max": 200, "step": 1, "group": "Baseline", "tooltip": "...", "line": 12 },
                   { "name": "maTypeInput", "title": "Baseline MA Type", "type": "string", "default": "ALMA", "options": ["SMA","EMA","ALMA"], "line": 11 }] }
```
`type` is `int | float | bool | string | source | color | timeframe | session | symbol | text_area | price | time | enum`. `errors` lists stored overrides that no longer validate against the source.

`PUT /api/scanners/:id/inputs` body `{ "inputs": { "<name or title>": value } }` → validates (unknown names, types, minval/maxval, options), stores the coerced map as `scanners.<id>.inputs` (an empty object clears all overrides) and re-runs the scanner (backtest + live) with the new values. Returns `{ ok: true, overrides, queued }` or `{ ok: false, errors: ["maLenInput: 999 is above maxval 200", "unknown input \"nope\""], overrides }` (HTTP 200). PineTS validates again at run time; a rejected override makes the run fail with `lastRun.error = "input overrides rejected: …"` instead of silently using the default.

`GET /api/scanners/:id/rule` → `{ id, rule: "trailing"|"oscillator"|null, available: ["trailing","oscillator"], candidates: { trailing: { title, flips, merged } | null, oscillator: { title, mode: "zero"|"obos", ob, os, crosses } | null }, sampled: { symbol, tf, plots: [{ title, style, overlay }] } | null }` — which plot each generic rule would pick from the last overlay run.

`PUT /api/scanners/:id/rule` body `{ "rule": "trailing" | "oscillator" | null }` → sets the generic derivation rule (replaces any per-script rule) and re-runs the scanner. `trailing`: entries when the close flips to the other side of the trailing-stop/SuperTrend overlay, the trail is the stop. `oscillator`: zero-line crosses, or leaving oversold (long) / overbought (short) on the pane oscillator; stops/targets from ATR.

`POST /api/scanners/:id/run` → runs now on all its symbols/timeframes; returns `{ "queued": 2 }`.

`GET /api/scanners/:id/source` → `{ "id", "source": "<original pine>", "patched": "<pine actually executed>", "patches": ["label.all-size"] }`

`GET /api/scanners/:id/overlay?symbol=BTCUSD&tf=15m` → last run's plot data for charting:
```json
{ "at": 1789902184652, "plots": [{ "title": "Trail", "style": "line", "overlay": true, "data": [{ "time": 1, "value": 2, "color": "#f00" }] }],
  "shapes": [{ "title": "Long", "time": 1, "shape": "label_up", "location": "belowbar", "color": "#0f0" }],
  "labels": [{ "time": 1, "y": 80000, "text": "TP1 81021", "color": "#fff" }] }
```

### Script-reported lifecycle (chart)

`GET /api/chart/script-lifecycle?scanner=<scannerId>&symbol=ETHUSD&tf=5m` → what a Willy Algo script
reported over the configured history (`historyBars`, closed bars only). Every Willy script whose catalogue
role is `Trade setup` or `Signal only` is replayed: the six with a validated author adapter through it
(`"reader": "author"`: entry, stop, three targets, stop moves and the script's exit, folded per trade), every
other one through its scanner's own configured reading (`"reader": "configured"`: signals only). These are
script-reported levels, not bot fills. Read access, like the other `GET /api/chart/*` routes.

```json
{ "scannerId": "liquidity-trail-matrix", "sourceScannerId": "liquidity-trail-matrix-author-native",
  "symbol": "ETHUSD", "tf": "5m", "status": "ok", "reason": null,
  "from": 1789601100000, "through": 1789900800000, "bars": 1000, "reader": "author",
  "signals": [{ "kind": "entry", "side": "long", "time": 1789890000000, "price": 3120.5, "stop": 3105.2,
    "targets": [3135.8, 3151.1, 3166.4], "score": null, "label": "🟢 LONG", "exitType": null },
              { "kind": "exit", "side": "long", "time": 1789891200000, "price": 3135.8, "stop": null,
    "targets": [], "score": null, "label": "TP1", "exitType": "tp1" }],
  "trades": [{ "id": "1789890000000:long", "side": "long", "entryTime": 1789890000000,
    "entryPrice": 3120.5, "stop": 3105.2, "targets": [3135.8, 3151.1, 3166.4], "score": null,
    "events": [{ "type": "tp1", "time": 1789891200000, "price": 3135.8 },
               { "type": "stop_update", "time": 1789891200000, "price": 3120.5 },
               { "type": "be", "time": 1789893000000, "price": 3120.5 }],
    "exit": { "type": "be", "time": 1789893000000, "price": 3120.5 } }] }
```

- `scanner` is any registered scanner id (a comparison cohort id `plan:…` resolves to its source scanner).
  When it belongs to one of the six Willy contracts with a validated author adapter (Structure-Anchored VWAP,
  Liquidity Trail Matrix, Synapse Trail Pro, Reactive Trail System, Reaction Level Matrix, STRAT Trap & VWAP
  Engine), the server replays that contract's research profile (`sourceScannerId`: `<base>-author-native`, or
  `structure-anchored-vwap-upstream-2-0`) with the profile's own inputs and reader 3. The profile stays
  disabled for trading; the replay does not need it enabled.
- Any other Willy script whose role is `Trade setup` or `Signal only` is replayed with `"reader":
  "configured"`: the scanner's own patched source with its configured inputs and timezone, read exactly as
  the bot's scan reads it (`readingOf` over the merged scanner config — reader revision, entry channels,
  label allow-list, title sides, inversion, bar length, per-scanner or generic rule — then `extractEvents`),
  whether or not the scanner is enabled. `sourceScannerId` is the scanner replayed: the one asked for when
  it is registered with status `ok` and a source, otherwise the first of the contract's scanner ids (then
  their `-author-native` ids) that is. A variant is resolved to a contract through its `variantOf`. `trades`
  is `[]`: no lifecycle is folded for a configured reading.
- `reader` and `signals` are present on `"status": "ok"` only. `signals` are the reader's entry and exit
  events in time order, the newest 300 of the window: `time` is the open time of the reporting bar, `side`
  is null when the reader gave none, `price`/`stop`/`score` are null and `targets` is empty when the script
  reported none, `label` is the reader's label (at most 80 characters), `exitType` is null on entries.
  Informational events are not listed. For the author reader they are the same events `trades` is folded
  from.
- A script that is not a Willy publication, a Willy script whose role is `Context` or `Manual / restricted`,
  an author profile that is not installed or not on reader 3, and a Willy script with no registered scanner
  that can run answer `200` with `"status": "unsupported"`, `"sourceScannerId": null`, a short `reason`,
  `from`/`through` null, `bars` 0, no trades and no `reader`/`signals`.
- Times are bar open times in ms. `from`/`through` are the first and last closed bar replayed. Event types:
  `tp1`, `tp2`, `tp3`, `stop_update` (`price` is the new stop), `sl`, `be`, `flip`, `close`; `price` is null when
  the script reported none. `exit` is the event that ended the trade (`tp3`, `sl`, `be`, `flip` or `close`) and
  is also the last entry of `events`; `exit: null` means the script reported no exit up to `through`. Nothing
  is inferred from candles, so trades opened before the window or closed without an alert are not completed.
  When an entry and an exit share a bar, the exit goes to the trade already open before that bar if it fits
  it, otherwise to the trade entered on that bar when their sides agree.
- `400` for a missing, lower-case or otherwise invalid `symbol` (upper-case only: `ETHUSD`, not `ethusd`), a
  symbol the exchange does not list (`Unknown symbol`; answered only for a script that is replayed), an invalid
  `tf`, or an unknown `scanner` or cohort (`Unknown scanner`). `503` with `{ "error": … }` when the replay
  could not run: too few closed candles, the replay queue full or stopped, or the script run failed or timed
  out. These are transient; retry later. An unknown symbol, too few candles, a run dropped before it started
  and a candle read that threw are remembered for 60 s, a failed or timed-out script run for 5 minutes, and
  answered from memory meanwhile. (The board waits longer before it retries a failed script; see below.)
- Read-only: it writes nothing, creates no signal, position or order, changes no configuration and subscribes
  no candle stream. Replays run one at a time in a queue of their own (at most 12 waiting, then `503`), so
  they never hold a slot of the dashboard's report queue. A chart request always runs before any queued
  board replay (below). The result is cached per replayed scanner, symbol, timeframe and last closed bar, so
  polling within a bar does not run the script again. The cache holds at most 512 results, oldest out
  first, and only what the two endpoints return.
- In the isolated reporting process the replay runs in one disposable Pine worker process (384 MB heap cap),
  started on demand and stopped after 120 s without a request or when the API closes; it is never the
  engine's worker pool. In a combined process a chart's replay is queued in the engine's pool at background
  priority, as before; board replays never enter that pool and use the same disposable capped worker.
- A configured reading is the engine's backtest-mode reading over the replay window, not its live scan.
  The window is `historyBars` clamped to 200–4000 closed bars (the engine's backtest may read deeper when
  `validation.history.backtestBars` is larger); every event in the window is reported, where a live scan
  keeps only entries on the newest bar; and a scanner is replayed whether or not the engine would schedule
  it, so one that is disabled, hidden, quarantined or blocked from candle replay is still read. Inputs,
  timezone, tick size, rule selection and reader options are the scanner's own. A window the candle store does not track is fetched from public REST.

### Willy scanner board

`GET /api/chart/willy-board?symbol=ETHUSD&tf=5m` → one row per catalogued WillyAlgoTrader publication (all
48, in name order) with its latest signal on that frame. It answers at once from the replay cache of the
route above and never waits for a script: rows whose result is missing or stale are queued and reported as
they are now. Read access, like the other `GET /api/chart/*` routes.

```json
{ "symbol": "ETHUSD", "tf": "5m", "at": 1789900905000, "queue": { "running": true, "waiting": 30 },
  "scripts": [
    { "publication": "cdnBBG0A", "name": "Liquidity Trail Matrix", "role": "Trade setup",
      "scannerId": "liquidity-trail-matrix-author-native", "reader": "author", "state": "ready",
      "reason": null, "through": 1789900500000, "bars": 1000, "entries": 14,
      "latest": { "side": "long", "time": 1789890000000, "price": 3120.5, "stop": 3105.2,
        "targets": [3135.8, 3151.1, 3166.4], "score": null, "label": "🟢 LONG", "outcome": "be" } },
    { "publication": "qieolCzm", "name": "Pulse Trend Radar", "role": "Trade setup",
      "scannerId": "pulse-trend-radar", "reader": "configured", "state": "pending", "reason": null,
      "through": null, "bars": 0, "entries": 0, "latest": null },
    { "publication": "Z4DiNsKb", "name": "Bitcoin Almanac", "role": "Context", "scannerId": null,
      "reader": null, "state": "unsupported",
      "reason": "A \"Context\" script reports no trade signals to replay.",
      "through": null, "bars": 0, "entries": 0, "latest": null }] }
```

- `scannerId` is the scanner replayed, chosen as for the lifecycle route from the contract's first scanner
  id; asking `script-lifecycle` for it returns the same cached replay with the full signal list.
- `state`: `ready` (a result exists; `through` is the last closed bar it covers and may be older than the
  newest bar while its refresh is queued), `pending` (no result yet; queued, or waiting for room in the
  queue), `unsupported` (not replayed; `reason` says why) or `error` (the last replay failed; `reason` is one
  sentence — timed out, out of memory or worker stopped, dropped before it ran, too few candles, or the
  script's first error line). A script whose run failed is retried by the board after 5 minutes, then 10,
  20, 40, 80 and at most 160 minutes while it keeps failing; a successful run resets that. After a timeout or
  a worker death (out of memory) the script's other frames of the same symbol that have no result yet are
  `error` rows too — `reason` names the frame that failed — and are not run until that back-off ends, so a
  hung script costs one timeout per back-off window, not one per frame. A chart's lifecycle request is not
  held back by either rule beyond the lifecycle route's 5 minutes.
- `entries` counts entry signals in the replayed window (`bars` closed bars). `latest` is the newest entry
  signal that names a side, or null. `outcome` is set for the author reader only: the state of the trade
  that entry opened — its exit (`tp3`, `sl`, `be`, `flip` or `close`) when the script reported one, otherwise
  the furthest target it reported so far (`tp2`, `tp1`), or `open` when it reported neither —
  and null when the entry opened no trade (a repeat on the side already open) and for configured readings.
- A result is fresh while its `through` is the last closed bar, or while it was computed less than
  max(one bar, 5 minutes) ago; so a row is replayed at most once per bar on 5m and longer frames and at most
  once per 5 minutes on 1m and 3m.
- Load bounds. Replays run one at a time in the lifecycle route's worker and queue. Board replays wait
  behind every chart request, are deduplicated per (scanner, symbol, timeframe), number at most 64 waiting
  (the excess stays `pending` until a later request), and each is followed by a pause at least as long as
  the replay itself took and never under 250 ms, so board replays use at most half of the worker's time
  (the worker shares the API's single core). The scripts of
  one frame share one candle read. A frame whose board nobody has asked for in 120 s has its queued replays
  discarded, so nothing runs without a viewer. `queue` reports the shared queue: whether a replay is running
  and how many chart and board replays wait; `waiting` can be above zero while `running` is false (a refresh
  just queued, or the pause between two board replays). Each row's reading is derived once and reused until
  the scanner's config or source changes, so a poll does map lookups only. Reading a replay's result on the
  API's main thread is timed and logged as a warning (`script-replay`) when it takes over 50 ms.
- `400` for an invalid `symbol` or `tf`, and `Unknown symbol` once a queued replay has found that the
  exchange does not list it (remembered for 60 s; the first request for such a symbol answers `200` with
  pending rows). It writes nothing, creates no signal, position or order, changes no configuration and
  enables no scanner.

## Signals, positions, trades

`GET /api/signals?limit=200&scanner=<id>&symbol=BTCUSD&kind=entry&since=<ms>` → newest first
```json
[{ "id": 91, "at": 1789902184652, "barTime": 1789901100000, "scannerId": "reactive-trail-system", "scannerName": "Reactive Trail System",
   "symbol": "BTCUSD", "tf": "15m", "kind": "entry", "side": "long", "price": 78777.5,
   "sl": 78402, "tp": [79152.2, 79527, 79901], "score": 77.9, "label": "LONG", "message": "🟢 LONG | DELTA:BTCUSD | ...",
   "source": "alert", "levelsSource": "script", "action": "opened", "positionId": 12 }]
```
`kind` is `entry | exit | info`. `action` is what the paper engine did: `opened | closed | reduced | ignored | pending:awaiting tape fill | rejected:<reason>`.
Risk-layer vetoes read `rejected:risk <reason>` (e.g. `rejected:risk regime: ATR 0.29% < 0.3%`, `rejected:risk daily loss limit 15% hit (-15.40%)`).
In tape mode an entry is first `pending:awaiting tape fill` and becomes `opened` (with `positionId`) when the first print after the latency window fills it.

`GET /api/positions` → open positions
```json
[{ "id": 12, "scannerId": "reactive-trail-system", "scannerName": "...", "symbol": "BTCUSD", "tf": "15m", "side": "long",
   "qty": 12, "qtyOpen": 8, "contractValue": 0.001, "entryPrice": 78777.5, "entryAt": 1, "sl": 78777.5, "slOriginal": 78402,
   "tp": [79152.2, 79527, 79901], "tpHit": [true, false, false], "breakEven": true,
   "markPrice": 79000, "unrealizedPnl": 1.78, "realizedPnl": 1.5, "fees": 0.6, "riskAmount": 1000, "rMultiple": 0.6 }]
```
`POST /api/positions/:id/close` → closes at market (paper). `POST /api/paper/close-all`.

`GET /api/trades?limit=200&scanner=<id>&symbol=` → closed trades newest first
```json
[{ "id": 7, "positionId": 12, "scannerId": "...", "scannerName": "...", "symbol": "BTCUSD", "tf": "15m", "side": "long",
   "qty": 12, "entryPrice": 1, "exitPrice": 1, "entryAt": 1, "exitAt": 1, "pnl": 12.3, "pnlPct": 0.4, "fees": 0.6,
   "rMultiple": 1.2, "exitReason": "tp3 | sl | be | script_exit | reversal | manual | tp_partial",
   "fills": [{ "at": 1, "price": 1, "qty": 4, "reason": "tp1" }] }]
```

`GET /api/orders?limit=200` → fills/executions log `[{ "id", "at", "positionId", "scannerId", "symbol", "side": "buy|sell|pay|receive", "qty", "price", "fee", "reason" }]`
(`reason: "funding"` rows are funding charges: `qty` 0, `price` = mark, `side` `pay`/`receive`, `pnl` signed).

`GET /api/stats` →
```json
{ "equity": 101234.5, "initialEquity": 100000, "realizedPnl": 1100, "unrealizedPnl": 134.5, "fees": 22.1,
  "openPositions": 3, "trades": 52, "wins": 28, "losses": 24, "winRatePct": 53.8, "profitFactor": 1.4,
  "maxDrawdownPct": 2.1, "todayPnl": 210.3, "byScanner": { "<id>": { "...same stats fields as scanner.stats..." } },
  "bySymbol": { "BTCUSD": { "trades": 30, "pnl": 800 } } }
```

`GET /api/equity?scanner=<id>&limit=2000` → `[{ "at": 1, "equity": 100000, "realized": 0, "unrealized": 0 }]` (global when no scanner).

`POST /api/paper/reset` → wipes positions/trades/equity (keeps signals) and restarts at `initialEquity`.

`GET /api/backtest?scanner=<id>&symbol=BTCUSD&tf=15m` → last warm-backtest result for that scanner
`{ "at", "bars", "trades": [ ...trade objects... ], "stats": { ... }, "equity": [ {at, equity} ] }`

`POST /api/backtest/run` body `{ "scanner": id, "symbol", "tf" }` → re-runs and returns the same shape.

`GET /api/analytics` → `{ at, symbols: [{ symbol, backtest: Agg, live: Agg, scannersOn, profitableScanners, openPositions, unrealized }], scanners: [{ id, name, author, symbols, backtest: Agg, live: Agg, openPositions }], matrix: [{ scannerId, scannerName, symbol, backtest: Agg, live: Agg|null }], exits: [{ reason, ...Agg }], hours: [{ hour, live, backtest }], weekdays: [{ dow, live, backtest }], totals }` where `Agg = { trades, wins, winRatePct, pnl, fees, profitFactor }`. Backtest figures cover enabled scanners on their configured symbols only.

`GET /api/ml` → `{ trainedAt, samples, liveSamples, scannersWithModel, global: { model: Metrics, calibration: { a, b } | null, importance: [{feature,label,weight}], rules: [...], baseline }, scanners: [{ scannerId, scannerName, samples, liveSamples, baseline, model: Metrics, calibration, importance, rules }], drift, counts, config }`
`POST /api/ml/train` → trains now, returns the same shape. `GET /api/ml/scanner/:id`, `GET /api/ml/samples?scanner=&limit=`.
Rule shape: `{ feature, label, kind: "prefer"|"avoid", condition, n, coverage, winRate, avgR, baselineAvgR, lift, text }`. Signals carry `mlProb` (calibrated); config has `ml: { minProb, useAsScore }`.

`Metrics` (walk-forward: the model is fitted on the oldest 80 % of samples and every number below comes from the newest 20 %):
```json
{ "holdout": 60, "accuracy": 0.62, "auc": 0.71, "logLoss": 0.66, "baseWinRate": 0.48,
  "walkForward": { "trainN": 240, "testN": 60, "trainTo": 1789900000000, "testFrom": 1789901000000, "testTo": 1789950000000 },
  "brier": 0.24, "brierCalibrated": 0.23, "logLossCalibrated": 0.65,
  "reliability":           [{ "lo": 0, "hi": 0.2, "n": 4, "predicted": 0.15, "observed": 0.25 }, "… 5 buckets"],
  "reliabilityCalibrated": [{ "lo": 0, "hi": 0.2, "n": 3, "predicted": 0.17, "observed": 0.33 }, "…"] }
```
`calibration` is a Platt scaling `p' = sigmoid(a·logit(p) + b)` fitted on the holdout and applied by every live score.

`drift` (feature drift: the last 200 live-scored feature vectors versus the global model's training distribution; present even before the first training):
```json
{ "at": 1, "n": 120, "window": 200, "threshold": 0.5, "drifted": 1,
  "features": [{ "feature": "atr_pct", "label": "ATR % of price", "trainMean": 0.42, "trainStd": 0.2, "liveMean": 0.9, "liveStd": 0.3, "shift": 2.4, "drifted": true }, "…"] }
```
`shift` is `(liveMean − trainMean) / trainStd`; a feature is `drifted` when |shift| > threshold and n ≥ 30.

## Validation (walk-forward, candle cache, shadow, consensus)

`GET /api/validation` →
```json
{ "at": 1, "status": { "running": false, "startedAt": 1, "finishedAt": 1, "total": 28, "done": 28, "failed": 0, "current": null, "errors": [{ "key": "id:BTCUSD:15m", "error": "…" }], "lastMs": 12345 },
  "config": { "history": {…}, "walkForward": {…}, "consensus": {…}, "shadow": {…}, "oos": {…}, "tuneTimeframes": false, "autoTune": { "minTrades": 3, "minProfitFactor": 1 } },
  "results": [{ "scannerId", "scannerName", "symbol", "tf", "at", "bars", "from", "to", "windows": 47, "selectedWindows": 21,
                "inSample": Stats, "outOfSample": Stats, "outOfSampleAll": Stats,
                "oosPass": false, "oosFlag": true, "inSamplePass": true, "enabled": true }],
  "history": [{ "symbol", "tf", "status": "idle|fetching|done|error", "bars", "from", "to", "chunks", "fetched", "requestedFrom", "requestedTo", "startedAt", "finishedAt", "error" }],
  "consensus": { "enabled", "minScanners", "windowBars", "votes", "recent": [...] },
  "autoTune": { "at", "reason", "scanners", "disabled", "provisional", "rule": "oos"|"in-sample" } | null }
```
`Stats = { trades, wins, losses, winRatePct, pnl, fees, grossProfit, grossLoss, profitFactor, maxDrawdownPct, avgR, weeks, positiveWeeks, negativeWeeks }`.
Semantics: the history is cut into rolling windows (`trainDays` in-sample, then `testDays` out-of-sample, advanced by `stepDays`). A window is *selected* when its in-sample result passes the auto-tune rule (trades ≥ minTrades, pnl > 0, PF ≥ minProfitFactor). `outOfSample` aggregates only the test windows that followed a selected window — what trading the tuner's picks would have produced; `outOfSampleAll` aggregates every test window. Trades are de-duplicated by entry time (test windows overlap when stepDays < testDays). `oosPass` applies the `autoTune.oos` thresholds; `oosFlag` marks OOS PF < 1; `enabled` says whether the pair is currently traded.

`GET /api/validation/:scanner` → `{ scannerId, scannerName, summaries: [...as above], results: [{ ...summary fields, opts, windows: [{ index, trainFrom, trainTo, testFrom, testTo, inSample: {trades,pnl,profitFactor,winRatePct}, selected, outOfSample: {…} }], trades: [OOS trade objects, newest first, ≤ 300], weekly: [{ week: "2026-W38", from, pnl, trades }] }] }`.

`POST /api/validation/run` body `{ "scanner"?: id, "symbol"?: "BTCUSD", "tf"?: "15m", "days"?: 60, "wait"?: false }` → runs walk-forward validation for every active scanner × symbol × timeframe (or the given subset; an explicit `scanner` runs even when disabled). Default: starts in the background and returns `{ started, jobs, status }`; poll `GET /api/validation`. With `wait: true` it returns `{ jobs, done, failed, ms, status, results }` when finished. Each pair fetches `days` of history through the candle cache (first time only), runs the script once over the whole history and replays every window with the paper engine's backtester.

`GET /api/validation/history` → `{ config, requests, series: [...history entries as above] }` — coverage of the SQLite candle cache (`candles` table) and fetch progress.
`POST /api/validation/history/fetch` body `{ "symbol"?, "tf"?, "days"? }` → pre-fetches deep history for the given (default: every tracked) series in 4,000-bar chunks, sequential per symbol; returns `{ started: [{ symbol, tf, bars }] }`.

`GET /api/validation/shadow` → the archived legacy ML comparison, retained read-only. It no longer consumes prices or signals:
```json
{ "archived": true, "enabled": false, "since": 1, "initialEquity": 100000, "minProb": 0.55, "at": 1,
  "variants": { "ungated": Variant, "ml-gated": Variant },
  "comparison": { "equityDelta": -120.5, "pnlDelta": -120.5, "tradesDelta": -3, "gatedEntries": 7, "leader": "ungated"|"ml-gated"|"tie" } }
```
`Variant = { equity, realizedPnl, unrealizedPnl, openPositions, entries, gated, rejected: { reason: n }, stats: {…closed-trade stats…}, curve: [{ at, equity }], trades: [trade objects, newest first, ≤ 100], open: [{ id, scannerId, symbol, tf, side, qty, qtyOpen, entryPrice, entryAt, sl, tp, tpHit, mlProb, unrealizedPnl }] }`. Historically, `ml-gated` skipped entries whose `mlProb < minProb` (signals without a probability are taken). Both variants used independent position limits and fills. These legacy curves are not current account or Incubator evidence.
`POST /api/validation/shadow/reset` → HTTP 409; archived results cannot be reset through this endpoint.

`GET /api/validation/consensus` → `{ enabled, minScanners, windowBars, votes, recent: [{ scannerId, scannerName, symbol, tf, side, barTime, at }] }`. When `validation.consensus.enabled`, a live entry is rejected (`action: "rejected:consensus k/N"`) until `minScanners` distinct scanners have called the same side on the same symbol×tf within `windowBars` bars; the N-th one passes.

`GET /api/validation/auto-tune` → the last auto-tune report (any trigger): `{ at, reason: "warm-up"|"scheduled"|"refresh"|"api"|"manual", report: [{ id, name, before, after, beforeTimeframes, afterTimeframes, disabled, rule: "oos"|"in-sample", provisional, dropped, decisions: [{ symbol, tf: "15m"|null, keep, rule: "oos"|"in-sample"|"provisional", trades, pnl, profitFactor, positiveWeeks, reason }] }] }`.

`POST /api/validation/auto-tune` body `{ "oos"?: true, "tuneTimeframes"?: false, "minTrades"?, "minProfitFactor"? }` (defaults from `autoTune`) → runs auto-tune now and returns `{ applied, tuned, disabled, provisional, rule, report }`. With Incubator enabled, `applied=false`, `disabled=0`, and no allocation is written. With the OOS rule a scanner×symbol (×timeframe when `tuneTimeframes`) is kept only when its walk-forward **out-of-sample** result has ≥ `oos.minTrades` trades, PF ≥ `oos.minProfitFactor`, ≥ `oos.minPositiveWeeks` positive weeks and pnl > 0; pairs without walk-forward data fall back to the in-sample backtest rule and are marked `provisional`. The automatic runs (after warm-up and every `intervalHours`) use the same logic when Incubator is off and Auto-tune is enabled.

`GET /api/logs?limit=200&level=info` → `[{ "at", "level": "debug|info|warn|error", "scope": "feed|scanner|paper|api", "msg", "data" }]`

## Risk layer (phase 3)

`GET /api/risk` →
```json
{ "at": 1, "enabled": true, "halted": false, "haltReason": null, "manualHalt": null,
  "equity": 99941.5, "peakEquity": 100000, "drawdownPct": 0.06, "leverageMult": 1,
  "day":  { "start": 1789948800000, "startEquity": 100000, "pnl": -58.5, "pnlPct": -0.06, "limitPct": 15, "tripped": false, "trippedAt": null },
  "week": { "...same shape...", "limitPct": 30 },
  "positions": { "open": 1, "pending": 0, "max": 8, "bySymbol": { "ETHUSD": 1 }, "byScanner": { "<id>": 1 }, "maxPerSymbol": 2, "maxPerScanner": 4 },
  "scanners": { "<id>": { "consecutive": 2, "lastLossAt": 1, "cooldownUntil": 1, "dayPnl": -120.5, "inCooldown": true } },
  "exposure": { "tf": "15m", "netNotional": 106194, "netBetaNotional": 106194, "netPct": 106.3, "netBetaPct": 106.3, "limitPct": 0,
                "rows": [{ "symbol": "ETHUSD", "side": "long", "notional": 106194, "corr": 0.82, "beta": 87079 }] },
  "regime": { "enabled": true, "minAtrPct": 0.3, "noWeekend": true, "exempt": [] }, "config": { "...risk config..." },
  "rejections": [{ "at": 1, "scannerId": "<id>", "symbol": "BTCUSD", "side": "short", "reason": "regime: ATR 0.29% < 0.3%" }] }
```
`halted` is true while a manual halt or a tripped daily/weekly kill switch blocks new entries (open positions keep running to their levels unless `closeAllOnKill`).
Kill switches reset automatically when the UTC day / ISO week (Monday 00:00 UTC) rolls; `POST /api/paper/reset` also restarts the bookkeeping.

`POST /api/risk/kill` body `{ "reason": "ops", "closeAll": false }` → manual halt (no new entries until reset); `closeAll: true` also flattens the paper account (`exitReason: "risk-kill"`). Returns the state.
`POST /api/risk/reset` → clears the manual halt, tripped switches and cooldowns; restarts the day/week windows and the equity peak from the current equity. Returns the state.

## Execution (phase 5, demo account only)

`GET /api/execution` →
```json
{ "mode": "dry-run", "host": "testnet", "baseUrl": "https://cdn-ind.testnet.deltaex.org", "hasKeys": false, "dryRun": true, "bracket": true, "products": 16,
  "brackets": [{ "positionId": 1, "symbol": "ETHUSD", "stop": { "id": "dry-2", "price": 2664.35, "size": 3953 }, "tps": [{ "id": "dry-3", "price": 2707.45, "size": 1581, "leg": 1 }] }],
  "lastReconcile": { "at": 1, "ok": false, "positions": 2, "orders": 1, "drift": [{ "symbol": "BTCUSD", "kind": "size", "paper": 200, "exchange": 150, "detail": "net contracts differ by -50" }] },
  "dryRunLog": [{ "at": 1, "action": "place", "payload": { "product_id": 1699, "size": 3953, "side": "buy", "order_type": "market_order", "reduce_only": false, "client_order_id": "vnedge-1-entry-…" } }] }
```
In `paper` mode the object is `{ mode: "paper", host: null, hasKeys: false, ... }`. `drift.kind` is `size | price | orders | orphan-position | orphan-orders`.

`POST /api/execution/reconcile` → runs the reconciliation now and returns `lastReconcile`.
`POST /api/execution/close-all` body `{ "confirm": true }` → cancels every open order on the exchange account and sends a reduce-only market order against every exchange position (demo host; logged only in dry-run). Returns `{ closed: [{ symbol, size, order }], cancelled: [product_id], dryRun }`. Without `confirm` → 500.

`GET /api/marks` → `{ at, fillSource, symbols: { "BTCUSD": { markPrice, at, last, tapeActive, funding: { ratePct, predictedRatePct, intervalSec, nextAt, at, lastChargedAt } } }, pending: [{ id, scannerId, symbol, tf, side, signalPrice, at, dueAt }] }` — exchange mark price and funding state per symbol (`ratePct` is Delta's percent-per-8h figure, 0.01 = 0.01 %), whether the tape is live, and tape-mode entries waiting for their fill.
## Operations

`GET /api/metrics` → Prometheus text exposition (`Content-Type: text/plain; version=0.0.4`). Also served at `/metrics`. `?format=json` returns the same values as a JSON object. Names are prefixed `vnedge_`:

| metric | type | meaning |
|---|---|---|
| `bars_closed_total{symbol,tf}` | counter | bar closes announced to scanners |
| `script_runs_total{status="ok"\|"error"}`, `script_runs_per_minute`, `script_errors_per_minute` | counter / gauge | Pine runs and failures |
| `signals_total{kind,action}`, `trades_closed_total{result}`, `fills_total` | counter | signals, closed trades, fills |
| `feed_connected`, `feed_last_tick_age_seconds`, `feed_status_changes_total{connected}` | gauge / counter | websocket state |
| `worker_queue_depth`, `worker_busy`, `worker_pool_size`, `worker_respawns` | gauge | worker pool |
| `open_positions`, `paper_equity`, `paper_realized_pnl`, `paper_unrealized_pnl`, `paper_drawdown_from_peak_pct`, `backtests_total` | gauge | account |
| `candle_gaps_found_total`, `candle_gaps_filled_total`, `candle_integrity_events_total{type}`, `clock_drift_ms` | gauge / counter | candle integrity |
| `alerts_sent_total`, `alerts_active`, `backup_last_timestamp_seconds`, `backup_failures_total`, `db_size_bytes`, `db_errors_total`, `log_file_bytes`, `log_entries_total{level}` | gauge / counter | ops |
| `process_resident_memory_bytes`, `process_heap_used_bytes`, `process_cpu_percent`, `process_uptime_seconds`, `event_loop_lag_p50_ms`, `event_loop_lag_p99_ms`, `event_loop_lag_max_ms` | gauge | process |

`GET /api/ops` → the `{ integrity, alerts, ops }` block of `/api/health`.

`GET /api/ops/integrity` → integrity counters plus `series: [{ symbol, tf, bars, loaded, lastBarTime, lastClosedAt, loadedAt, gaps: [<missing bar start ms>…] }]`.
`POST /api/ops/integrity/check` → resyncs every tracked series (gap backfill), re-measures clock drift and re-checks symbols now: `{ filled: { "BTCUSD:15m": 2 }, driftMs, symbols: { delisted, changed }, integrity }`.

`GET /api/ops/backups` → backup status plus `files: [{ file, bytes, at }]` newest first.
`POST /api/ops/backup` → snapshot now: `{ file, bytes, at, ms, pruned: [...], status }`.

`GET /api/ops/alerts` → alert status, `recent: [{ at, key, text, delivered, error? }]` (newest first, last 20) and the monitor state.
`POST /api/ops/alerts/test` body `{ "text": "hello" }` sends a message (`{ delivered, configured, lastSent }`); `{ "evaluate": true }` runs the condition evaluation immediately and returns the alert status; `{ "summary": true }` sends the daily summary now.

`POST /api/ops/logs/rotate` → rotates `data/logs/vnedge.log` now; returns the log file stats.

Alert keys used by the monitor: `feed.disconnected`, `workers.crashloop`, `workers.queue`, `paper.drawdown`, `candles.stale`, `disk.low`, `db.errors`.

## Server-Sent Events

`GET /api/events` — `text/event-stream`. Each message has `event:` name and `data:` JSON.

| event      | data                                                        |
|------------|-------------------------------------------------------------|
| `hello`    | `{ now, health }`                                           |
| `tick`     | `{ symbol, price, time }` (throttled to ~2/s per symbol)    |
| `candle`   | `{ symbol, tf, bar: {time,open,high,low,close,volume}, closed: bool }` |
| `signal`   | a signal object (see `/api/signals`)                        |
| `position` | `{ type: "opened"|"updated"|"closed", position }`           |
| `trade`    | a closed trade object                                       |
| `order`    | an order fill object                                        |
| `scanner`  | `{ id, lastRun, stats }`                                    |
| `stats`    | the `/api/stats` object (every ~5 s and after each trade)   |
| `health`   | the `/api/health` object (every ~10 s)                      |
| `log`      | a log entry                                                 |

Clients should reconnect with backoff; the server sends `: ping` comments every 15 s.
