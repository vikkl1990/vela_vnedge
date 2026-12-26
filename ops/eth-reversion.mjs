// Read-only comparison of real Paper closes. A skip has no replacement trade.
// node --no-warnings ops/eth-reversion.mjs <db> [first-entry-ms]
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

export function metrics(positions, extraBps = 0) {
  let wins = 0,
    gains = 0,
    losses = 0,
    peak = 0,
    drawdown = 0,
    best = 0;
  for (const p of [...positions].sort((a, b) => a.exit_at - b.exit_at || a.id - b.id)) {
    const net = p.realized_pnl - p.fees - (p.entry_price * p.qty * p.contract_value * extraBps) / 10000;
    assert(Number.isFinite(net));
    if (net > 0) {
      wins++;
      gains += net;
      best = Math.max(best, net);
    } else losses -= net;
    peak = Math.max(peak, gains - losses);
    drawdown = Math.max(drawdown, peak - (gains - losses));
  }
  const trades = positions.length;
  return {
    trades,
    wins,
    wrPct: trades ? (100 * wins) / trades : null,
    pf: losses ? gains / losses : gains ? 'Inf' : null,
    net: gains - losses,
    drawdown,
    netWithoutBestWin: gains - losses - best,
  };
}

export function comparison(rows) {
  const passed = rows.filter((r) => r.verdict === 'pass');
  return {
    observed: metrics(rows),
    passed: metrics(passed),
    skipped: metrics(rows.filter((r) => r.verdict === 'skip')),
    unknown: metrics(rows.filter((r) => r.verdict === 'unknown')),
    observedExtra5bps: metrics(rows, 5),
    passedExtra5bps: metrics(passed, 5),
  };
}

export function forward(db, start = 0) {
  assert(Number.isSafeInteger(start) && start >= 0, 'Expected an entry timestamp in milliseconds');
  // Admission precedes a pending fill. Later status changes can have the same
  // position id but never supply a new comparison.
  const rows = db
    .prepare(
      `
    SELECT p.id, p.exit_at, p.entry_price, p.qty, p.contract_value, p.realized_pnl, p.fees,
           json_extract(d.snapshot,'$.ethReversion.verdict') AS verdict,
           json_extract(d.snapshot,'$.ethReversion.mode') AS mode
    FROM positions p JOIN decision_trace d
      ON d.position_id=p.id AND d.book=p.bt AND d.signal_id IS p.signal_id
      AND d.scanner_id=p.scanner_id AND d.symbol=p.symbol AND d.tf=p.tf
    WHERE p.bt=0 AND p.symbol='ETHUSD' AND p.status='closed'
      AND p.entry_at>=? AND p.exit_reason!='manual'
      AND d.stage IN ('opened','reversed','pending')
      AND json_extract(d.snapshot,'$.ethReversion.version')=1
  `,
    )
    .all(start);
  assert.equal(new Set(rows.map((r) => r.id)).size, rows.length, 'Duplicate decision evidence');
  // Enforced admissions have no observed outcome for rejected signals.
  return {
    observe: comparison(rows.filter((r) => r.mode === 'observe')),
    enforcedCloses: metrics(rows.filter((r) => r.mode === 'enforce')),
  };
}

if (import.meta.main) {
  assert(process.argv[2], 'Usage: node ops/eth-reversion.mjs <db> [first-entry-ms]');
  const db = new DatabaseSync(process.argv[2], { readOnly: true });
  try {
    console.log(JSON.stringify(forward(db, Number(process.argv[3] ?? 0)), null, 2));
  } finally {
    db.close();
  }
}
