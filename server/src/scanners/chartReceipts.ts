import {
  CHART_WINDOW_LIMITS,
  initChartWindows,
  saveChartSource,
  saveChartWindow,
  pruneChartWindows,
  loadChartWindow,
} from './chartWindows.ts';
import { policyReading, stablePolicy } from '../paper/tradePolicy.ts';
import { alertKey, labelKey } from '../../../shared/chartChannels.ts';
import type { Db } from '../db.ts';
import type { WorkerResult } from '../pine/worker.ts';
import type { Bar } from '../data/candleStore.ts';
import type { ScannerConfig } from '../config.ts';
import { declaredChannels, type ScanEvent } from './extractor.ts';
import type { SignalReceipt } from '../../../shared/chartVerification.ts';
import { sourceHash } from '../paper/fingerprint.ts';
import { createHash } from 'node:crypto';
import { chartHistoryText } from '../../../shared/chartVerification.ts';
export const chartReadingHash = (id: string, sc: Partial<ScannerConfig> | undefined) =>
  createHash('sha256')
    .update(stablePolicy([id, policyReading(sc)]))
    .digest('hex');
const initialized = new WeakSet<Db>();

export function initChartReceipts(db: Db) {
  if (initialized.has(db)) return;
  db.run(
    'CREATE TABLE IF NOT EXISTS chart_signal_receipts(scanner_id TEXT NOT NULL,symbol TEXT NOT NULL,tf TEXT NOT NULL,at INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scanner_id,symbol,tf))',
  );
  db.run('CREATE INDEX IF NOT EXISTS idx_chart_receipts_at ON chart_signal_receipts(at)');
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_chart_receipts_history ON chart_signal_receipts(json_extract(payload,'$.historyHash'))",
  );
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_chart_receipts_source ON chart_signal_receipts(json_extract(payload,'$.sourceHash'))",
  );
  initChartWindows(db);
  db.afterCommit(() => initialized.add(db));
}
/** One bounded latest-bar receipt per cell, from the existing run; never runs Pine or changes admission. */
export function recordChartReceipt(
  db: Db,
  id: string,
  symbol: string,
  tf: string,
  source: string,
  sc: Partial<ScannerConfig> | undefined,
  bars: Bar[],
  res: WorkerResult,
  events: ScanEvent[],
  cohort?: SignalReceipt['cohort'],
  paperInputs?: Record<string, number>,
) {
  try {
    const bar = bars.at(-1);
    if (!bar || !res.ok || bars.length > CHART_WINDOW_LIMITS.bars) return;
    initChartReceipts(db);
    const historyText = chartHistoryText(bars, bar.time);
    const outputs: SignalReceipt['outputs'] = Object.create(null);
    let count = 0,
      truncated = false;
    for (const p of [
      ...res.shapes.map((s) => ({
        title: s.key ?? s.title,
        kind: 'shape' as const,
        value: s.times.includes(bar.time) ? 1 : 0,
      })),
      ...res.plots.map((p) => ({
        title: p.key ?? p.title,
        kind: 'plot' as const,
        value: p.data.findLast((v) => v.time === bar.time)?.value ?? null,
      })),
    ]) {
      if (++count > 80 || p.title.length > 160 || Object.hasOwn(outputs, p.title)) {
        truncated = true;
        continue;
      }
      outputs[p.title] = { kind: p.kind, value: p.value };
    }
    if (events.filter((e) => e.barTime === bar.time && e.kind !== 'info').length > 30) truncated = true;
    const receipt: SignalReceipt = {
      scannerId: id,
      symbol,
      tf,
      barTime: bar.time,
      at: Date.now(),
      sourceHash: sourceHash(source),
      inputs: { ...sc?.inputs, ...paperInputs },
      timezone: sc?.timezone ?? 'UTC',
      historyFrom: bars[0].time,
      bars: bars.length,
      historyHash: createHash('sha256').update(historyText).digest('hex'),
      candle: bar,
      outputs,
      ...(cohort ? { cohort } : {}),
      signals: events
        .filter((e) => e.barTime === bar.time && e.kind !== 'info')
        .map((e) => ({ kind: e.kind, side: e.side, label: e.label, source: e.source }))
        .slice(0, 30),
      readingHash: chartReadingHash(id, sc),
      signalMetadata: res.signalMetadata,
      channels: {
        alerts: res.alerts
          .filter((a) => a.time === bar.time)
          .slice(0, 300)
          .map((a) => alertKey(a, bars))
          .sort(),
        labels: res.labels.map((l) => labelKey(l, bars)).sort(),
        labelsVerified: !(/label\.new/.test(source) && /plot(?:shape|char|arrow)\s*\(/.test(source)),
        truncated: res.labels.length >= 300 || res.alerts.filter((a) => a.time === bar.time).length > 300,
      },
      signalCoverage:
        sc?.sources?.length === 1 &&
        sc.sources[0] === 'shape' &&
        !declaredChannels(source).has('alert') &&
        !declaredChannels(source).has('alertcondition') &&
        !/label\.new/.test(source) &&
        res.shapes.length > 0 &&
        !res.alerts.length &&
        !res.labels.length &&
        !sc?.rule &&
        events.every((e) => e.source === 'shape')
          ? 'shape'
          : 'outputs-only',
      truncated,
    };
    db.transaction(() => {
      saveChartSource(db, receipt.sourceHash!, source, receipt.at);
      saveChartWindow(db, receipt.historyHash!, historyText, receipt.at);
      db.run(
        `INSERT INTO chart_signal_receipts VALUES(?,?,?,?,?) ON CONFLICT(scanner_id,symbol,tf) DO UPDATE SET at=excluded.at,payload=excluded.payload WHERE json_extract(excluded.payload,'$.barTime')>=json_extract(chart_signal_receipts.payload,'$.barTime')`,
        id,
        symbol,
        tf,
        receipt.at,
        JSON.stringify(receipt),
      );
      // Keep the diagnostic receipt and exact input window in one commit. No I/O,
      // worker tasks, callbacks or additional Pine runs are scheduled by this capture.
      if (counts++ % 500 === 0)
        db.run('DELETE FROM chart_signal_receipts WHERE at<?', Date.now() - 7 * 86400000);
      pruneChartWindows(db, receipt.at);
    });
  } catch {
    /* diagnostics must not interrupt scanner decisions */
  }
}
let counts = 0;
export function chartReceipt(db: Db, id: string, symbol: string, tf: string): SignalReceipt | null {
  initChartReceipts(db);
  const row = db.get<{ payload: string }>(
    'SELECT payload FROM chart_signal_receipts WHERE scanner_id=? AND symbol=? AND tf=?',
    id,
    symbol,
    tf,
  );
  return row ? JSON.parse(row.payload) : null;
}

export type ChartReceiptArgs =
  Parameters<typeof recordChartReceipt> extends [Db, ...infer Rest] ? Rest : never;

/** Exact persisted primary inputs used by the recorded run. No REST refetch or invented recovery window. */
export function chartWindow(
  db: Db,
  id: string,
  symbol: string,
  tf: string,
  barTime: number,
): { bars: Bar[] } | null {
  const receipt = chartReceipt(db, id, symbol, tf);
  if (!receipt || receipt.barTime !== barTime || !receipt.historyHash) return null;
  return loadChartWindow(db, receipt);
}

/** Explain an unavailable diagnostic without refetching or reconstructing candles. */
export function chartWindowIssue(db: Db, id: string, symbol: string, tf: string, barTime: number): string {
  const r = chartReceipt(db, id, symbol, tf);
  if (!r || r.barTime !== barTime) return 'Matching scanner bar not retained; wait for a fresh scan';
  if (!r.historyHash) return 'Scanner candle history hash unavailable; comparison unverified';
  const row = db.get<{ at: number }>(
    'SELECT at FROM chart_input_windows WHERE history_hash=?',
    r.historyHash,
  );
  if (!row) return 'Captured candle window evicted or unavailable; comparison unverified';
  if (row.at < Date.now() - CHART_WINDOW_LIMITS.ageMs)
    return 'Captured candle window expired; comparison unverified';
  return 'Captured candle window failed integrity or size checks; comparison unverified';
}
