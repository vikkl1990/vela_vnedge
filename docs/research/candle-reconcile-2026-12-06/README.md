# Bot candles versus Delta's final candles (6 December 2026)

Read-only measurements on the VM (commit 431e4df), public REST data only. Decision 347 is the change they led to.

| measurement | result |
|---|---|
| Closing bar the scanner saw vs REST (176 bars, 15m/1h/4h) | 62 differ (35%): high 21%, low 9%, close 5% |
| Saved 1,000-bar scan windows vs REST (24 windows, 24,000 bars), bars loaded from REST at startup | 1 of 21,800 differ |
| Same windows, bars built from the websocket after the 4 Dec 13:13 UTC restart | 620 of 2,200 differ (28%): close 9.8%, high 11%, low 8%, volume 26% |
| Direction of the difference | bot high lower than final in 245 of 246; bot low higher in 170 of 175 |
| Size of a close difference | median 1.4 bps, p90 5.8, max 21 (35 on the live sample) |
| By timeframe (runtime-built bars) | 15m 32%, 1h 16%, 4h 19% |
| 72 scripts replayed on bot bars vs final bars, 4 markets | 44 of 281 runs change a signal (15.7%); 199 of 4,430 events in the runtime-built region differ (4.5%): 119 only with final bars, 80 only with the bot's |
| When REST's 15m candle is final (10 markets, one close) | identical at +2 s, +10 s, … +600 s |

Limits: four markets in the replay; no difference on the last bar of those windows, so the live miss rate for the decision bar is not measured; REST finalization timing is one 15m close on ten liquid markets (the pass at +60 s covers late ones).

## Scripts

- `candles-vs-rest.mjs <dir>`: closing bars (exported from `chart_signal_receipts`) vs REST.
- `history-windows-vs-rest.mjs <dir>` and `bar-difference-pattern.mjs <dir>`: saved scan windows (`chart_input_windows`) vs REST, before/after the restart, and the direction of the differences.
- `parity-build-inputs.mjs <dir>` and `parity-compare-signals.mjs <dir>`: build bot-bar and final-bar candle files, run `server/src/cli/parity-dump.ts` on the VM for each (`WORKERS=2`, `nice`, a 4 GB `systemd-run --user --scope`), then compare alert and shape bar times.
