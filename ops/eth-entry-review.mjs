// Descriptive comparisons on retained ETH Paper receipts. A skipped entry
// also changes available margin, so this is never a simulated equity gain.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { Db } from '../server/src/db.ts';
import { spentEthEntry, ethSetupOrigin } from '../server/src/paper/ethEntryIdentity.ts';
const rows = JSON.parse(gunzipSync(readFileSync(process.argv[2])).toString());
const db = new Db(':memory:');
const signals = new Map(rows.signals.map((x) => [x.id, x]));
const previous = new Map(),
  results = [];
for (const p of rows.positions.sort((a, b) => a.entry_at - b.entry_at || a.id - b.id)) {
  if (p.tf !== '1m') continue;
  const s = signals.get(p.signal_id);
  assert(
    p.bt === 0 &&
      p.symbol === 'ETHUSD' &&
      s?.kind === 'entry' &&
      s.position_id === p.id &&
      s.scanner_id === p.scanner_id &&
      s.side === p.side &&
      s.tf === p.tf,
  );
  const key = JSON.stringify([p.scanner_id, p.policy_id]);
  const prior = previous.get(key);
  const event = { side: p.side, message: s.message, barTime: s.bar_time };
  const duplicate = spentEthEntry(db, p.scanner_id, event);
  const origin = ethSetupOrigin(p.scanner_id, event);
  const gap = prior?.exit_at != null && prior.side === p.side ? p.entry_at - prior.exit_at : null;
  if (p.status === 'closed') {
    const fills = JSON.parse(p.fills).fills;
    assert(fills.some((f) => f.reason === 'entry' && f.qty === p.qty && f.price === p.entry_price));
    assert(Math.abs(fills.reduce((sum, f) => sum + f.pnl - f.fee, 0) - (p.realized_pnl - p.fees)) < 1e-6);
    results.push({
      id: p.id,
      scanner: p.scanner_id,
      tf: p.tf,
      policy: p.policy_id,
      side: p.side,
      signal: s.id,
      entry: p.entry_at,
      previous: prior?.id ?? null,
      duplicate: duplicate ?? null,
      origin: origin ?? null,
      gap,
      quick: gap !== null && gap >= 0 && gap <= 300000,
      overlap: gap !== null && prior.exit_at > (origin ?? s.bar_time),
      exit: p.exit_at,
      reason: p.exit_reason,
      net: p.realized_pnl - p.fees,
    });
  }
  previous.set(key, p);
  db.run(
    "INSERT INTO signals(id,at,bar_time,scanner_id,scanner_name,symbol,tf,kind,side,label,message,source,action,position_id) VALUES(?,?,?,?,?,'ETHUSD','1m','entry',?,?,?,'alert',?,?)",
    s.id,
    s.at,
    s.bar_time,
    s.scanner_id,
    p.scanner_name,
    s.side,
    String(s.id),
    s.message,
    s.action,
    p.id,
  );
  db.run(
    "INSERT INTO positions(id,status,scanner_id,scanner_name,symbol,tf,side,qty,qty_open,contract_value,entry_price,entry_at,signal_id,bt) VALUES(?,?,?,?,'ETHUSD','1m',?,?,?,?,?,?,?,0)",
    p.id,
    p.status,
    p.scanner_id,
    p.scanner_name,
    p.side,
    p.qty,
    p.qty_open,
    p.contract_value,
    p.entry_price,
    p.entry_at,
    p.signal_id,
  );
}
db.db.close();
console.log(JSON.stringify({ promotionEligible: false, cutoff: rows.cutoff, results }));
