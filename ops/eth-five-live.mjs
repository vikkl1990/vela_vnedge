// Verify current Paper fills separately from all hypothetical fills.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { loadControls } from './eth-exit-controls.mjs';
import { csv } from './eth-combined-report.mjs';

export function verifiedFills(data, since) {
  assert(data.live === true && Number.isSafeInteger(since) && since >= data.start && since < data.cutoff);
  const controls = loadControls(data);
  const rows = [];
  for (const { p, cell, cfg } of controls) {
    if (!p.fills.some((f) => f.at >= since && f.qty > 0)) continue;
    assert(
      cell.verified && cfg.ethScannerPaper.independentSides && cell.model === 'coordinated-depth-v1',
      'Unverified recent Paper position #' + p.id + ': ' + cell.error,
    );
    for (const f of p.fills) {
      if (f.at < since || f.qty <= 0) continue;
      assert(f.at < data.cutoff);
      rows.push({
        asOfUTC: new Date(data.cutoff).toISOString(),
        timestampUTC: new Date(f.at).toISOString(),
        id: p.id,
        order: f.orderId,
        scanner: p.scannerId,
        tf: p.tf,
        side: p.side,
        reason: f.reason,
        qty: f.qty,
        price: f.price,
        fee: f.fee,
        waived: f.feeWaived,
        liquidity: f.liquidity,
        initialMargin: (p.entryPrice * p.qty * p.contractValue) / p.marginLeverage,
        leverage: p.marginLeverage,
        status: p.status,
        closedNet: cell.actual,
        entryClock: cell.entryClock,
        exitClock: cell.exitClock,
      });
    }
  }
  const expected = data.orders
    .filter((o) => o.at >= since && o.qty > 0)
    .map((o) => o.id)
    .sort((a, b) => a - b);
  rows.sort((a, b) => a.order - b.order);
  assert.deepEqual(
    rows.map((r) => r.order),
    expected,
    'Missing or duplicate Paper fill',
  );
  return rows;
}
if (import.meta.main) {
  const [file, after, path] = process.argv.slice(2);
  const data = JSON.parse(gunzipSync(readFileSync(file)));
  const rows = verifiedFills(data, Number(after));
  if (rows.length) csv(path, rows);
  console.log(
    new Date(data.cutoff).toISOString(),
    rows.length,
    'verified fills',
    data.unfinished.length,
    'open in cohort',
  );
}
