# Local-PC backports — 29 November 2026

These are four selective backports, not a merge of Local-PC. Paper mode, risk limits, admission, source readers, evidence compatibility and promotion requirements remain unchanged. No third-party Pine sources or dependencies change.

## Chart startup recovery

Pine engine startup has one in-flight initialization and bounded retries (2, 5 and 15 seconds). A failed registration terminates the partial engine; unmount cancels retries. Selecting a script after exhausted retries can try again. A successful engine is reused. Main's captured history, candidate reader/cohort and closed-bar proof hooks remain intact. A browser-cached failed module download can still require a page reload; retries cannot make an unavailable release chunk exist.

## Identical in-flight scans

The key hashes every WorkerJob field, source, inputs and candle values. Imported libraries, request/footprint scripts, external series, strategy ledgers, unbounded history and background work do not share. Each consumer receives independent result arrays. Settled results are never cached.

A live caller cannot join lower-priority work; same-tier rank is preserved. Each consumer has its own absolute queue deadline. Dispatch checks that deadline even if the event loop delayed its timer. A consumer expiring does not cancel the owner. Shared failures may retry once independently with the original remaining queue budget. Reserved lanes, queue limits and expiry rules do not change. Pool health reports unique/shared runs and expired consumers.

## Durable candle archive and older-period evaluation

`data/candle-archive.db` is market research data, not a trading ledger. An isolated worker receives a bounded mailbox of runtime closed minutes/five-minute bars, rolling up only complete five-minute windows; SQL, retention and public REST execute there. The mailbox holds at most 2,048 bars, normal batches at most 256; overflow and failures are visible in authenticated health. Shutdown flushes buffered bars and detaches listeners. No credentials enter this worker.

Retention is at most 365 days and 2 million rows, with a 1 GiB SQLite page ceiling and bounded correction history. Candles require a closed, aligned timestamp, finite valid OHLC and nonnegative volume. Revisions are recorded rather than silently ignored. Storage is private. Gaps, failed writes and unavailable data do not become synthetic bars.

Quiet-period backfill makes at most one public Delta India request per 30 seconds, at most 1,000 requested 5-minute bars per page, for up to 32 observed symbols (majors first, then other tracked markets). It pauses during active Pine work, within 90 seconds after a 15-minute close, before the next close, or when load observations are stale. All runtime-observed minute/five-minute pairs can be archived without retaining redundant timeframe copies; the 32-symbol bound applies only to historical REST backfill. Backfill cursors survive restart. Depth and ticks continue in the existing replay archives; candles cannot replace them. Retention limits are not promises of complete coverage.

The CLI evaluates a fixed current policy across explicitly chosen, disjoint older periods:

```bash
cd server
node --no-warnings=ExperimentalWarning src/cli/archive-oos.ts \
  ../data/candle-archive.db SCANNER BTCUSD 15m \
  2026-09-01T00:00:00Z 2026-09-15T00:00:00Z \
  2026-10-01T00:00:00Z 2026-10-15T00:00:00Z
```

This example succeeds only after the archive actually covers both periods plus the configured warmup. It fails on gaps or forming/overlapping windows. This archive preview supports primary-series scripts; imported libraries and external requests require captured companion inputs and are explicitly refused by this CLI rather than fetched silently. The existing backtest tools are unchanged. Every result carries main's source/reader/input/policy/cost/market/window-content provenance. Current full product fees are a declared scenario; present Scalper enrollment is not retroactive. Funding and tick/depth queues are unavailable in this preview. It writes no journal rows, allocations, live configuration or promotion evidence. Do not tune on the holdout and call it independent evidence.

## Fee-in-R diagnostics

Record the fee gate's actual inputs in the existing `decision_trace`, including sized depth crossing, maker/taker admission role, resolved product rates, GST and the symbol-specific fee/risk ceiling. Recording failure cannot alter an admission result. Existing risk checks run unchanged. Do not anticipate a future exit waiver or voucher.

Signals show recorded admission budgets first, fresh current taker scenarios explicitly as estimates, and unavailable historical observations as “Not recorded.” Current estimates use cached market fee schedules and a fresh quote, never a missing spread interpreted as zero. Recorded values do not change when today's configuration changes. These are admission budgets against stop distance, not realized paid fees or certified maker fills.

## Verification

Run Node 22 and production-pinned Node 24 server suites, replay parity, runtime identity regression, server typecheck/lint/format/import-boundary checks, dashboard build/lint/unit checks, and desktop/mobile browser tests. Archive tests cover invalid data, revisions, restart, privacy, strict gap handling, worker shutdown and isolated failure. Scan tests cover independent deadlines, priority, delayed timer dispatch, failure budgets and result isolation. Fee tests cover role/GST/crossing, product rates, absent/corrupt history and depth-cost refusals.

Before restart, back up the journal and configuration, stage the tested dashboard and verify target-runtime checks. Preserve the full configuration hash and existing held policies. After restart verify a natural scan cycle, inbox settlement, fills when an eligible fresh signal occurs, archive capture, authentication and natural Telegram delivery. Never inject a trade to manufacture deployment proof.
