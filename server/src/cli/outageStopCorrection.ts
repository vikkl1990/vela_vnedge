/**
 * Correct a trade whose stop was touched while the server was off (decision 354).
 *
 *   node src/cli/outageStopCorrection.ts POSITION_ID STOP_BAR_OPEN_ISO BAR_OPEN_PRICE [--apply]
 *
 * The engine watches stops only while it runs. After an outage it values an open trade at the first price it sees, so a
 * trade whose stop was crossed in the gap can come back showing a gain, and can then fill targets it would never have
 * reached. This rewrites such a trade as the engine's own candle model would have closed it: the remaining quantity
 * exits at the stop (or the bar's open when that is worse) at the close of the 1m bar that first touched it, as a taker
 * with the trade's own slippage and fees. Every fill, order, path point, target print and ML sample stamped after that
 * bar is removed and saved to data/corrections/, and the equity record from that bar on is restated.
 *
 * STOP_BAR_OPEN_ISO and BAR_OPEN_PRICE are the open time and open price of the first 1m bar whose range reached the
 * stop, read from the exchange. Without --apply it only prints what it would do. Restart the server afterwards: the
 * running engine keeps closed trades in memory.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR } from '../config.ts';
import { rowToPosition } from '../paper/engine.ts';
import { fillExit, stopMarketReference, stopReason, stopRunaway, type Fill } from '../paper/logic.ts';

const [idArg, barIso, openArg, ...flags] = process.argv.slice(2);
const apply = flags.includes('--apply');
const id = Number(idArg), barOpenAt = Date.parse(barIso ?? ''), barOpen = Number(openArg);
if (!(id > 0) || !Number.isFinite(barOpenAt) || !(barOpen > 0)) { console.error('usage: outageStopCorrection.ts POSITION_ID STOP_BAR_OPEN_ISO BAR_OPEN_PRICE [--apply]'); process.exit(2); }
const at = barOpenAt + 60_000; // the engine stamps a historical bar's fills at the bar's close

const db = new DatabaseSync(path.join(DATA_DIR, 'vnedge.db'));
db.exec('PRAGMA busy_timeout=10000');
const row: any = db.prepare('SELECT * FROM positions WHERE id=?').get(id);
if (!row) { console.error(`no position ${id}`); process.exit(1); }
if (row.bt !== 0) { console.error('only the account book is corrected here'); process.exit(1); }
const before = { ...row };
const pos = rowToPosition(row);
const policy: any = row.policy_id ? JSON.parse((db.prepare('SELECT snapshot FROM trade_policies WHERE id=?').get(row.policy_id) as any).snapshot) : null;
if (!policy?.paper) { console.error('the position has no bound trade policy; its fee and slippage settings are unknown'); process.exit(1); }
if (pos.sl === null) { console.error('the position has no stop'); process.exit(1); }

// 1. undo every exit stamped after the stop bar
const late = pos.fills.filter((f: Fill) => f.at > at);
const lateExits = late.filter((f: Fill) => f.qty > 0 && f.reason !== 'entry');
for (const f of late) { pos.qtyOpen += f.reason === 'entry' ? 0 : f.qty; pos.realizedPnl -= f.pnl ?? 0; pos.fees -= f.fee ?? 0; }
pos.fills = pos.fills.filter((f: Fill) => f.at <= at);
for (const f of lateExits) { const m = /^tp([123])$/.exec(f.reason); if (m) pos.tpHit[Number(m[1]) - 1] = false; }
// a target whose leg holds no contracts counts as passed once an earlier one filled, as the engine left it before the outage
pos.status = 'open'; pos.exitAt = null; pos.exitPrice = null; pos.exitReason = null;
if (!(pos.qtyOpen > 0)) { console.error('nothing was open at the stop bar; no correction to make'); process.exit(1); }

// 2. the stop fill, by the engine's candle model
const reason = stopReason(pos);
const ref = stopRunaway(pos.side, stopMarketReference(pos.side, pos.sl, barOpen), policy.paper, undefined);
const qty = pos.qtyOpen;
const fill = fillExit(pos, ref, qty, reason, at, policy.paper, true);
if ((pos.status as string) !== 'closed') { console.error('the stop fill did not close the position'); process.exit(1); }

// 3. what else was written after the stop bar
const q = (sql: string, ...a: any[]) => db.prepare(sql).all(...a) as any[];
const lateOrders = q('SELECT * FROM orders WHERE position_id=? AND at>?', id, at);
const latePath = q('SELECT * FROM position_path WHERE position_id=? AND at>?', id, at);
const latePrints = q('SELECT * FROM paper_target_prints WHERE position_id=? AND at>?', id, at);
const lateTrace = q("SELECT * FROM decision_trace WHERE position_id=? AND at>? AND stage='closed'", id, at);
const sample = q('SELECT * FROM ml_samples WHERE scanner_id=? AND symbol=? AND tf=? AND at=? AND bt=0', row.scanner_id, row.symbol, row.tf, row.entry_at);
const peak = (db.prepare('SELECT r, at FROM position_path WHERE position_id=? AND at<=? ORDER BY r DESC, at ASC LIMIT 1').get(id, at) as any) ?? null;
if (peak) { pos.peakR = peak.r; pos.peakAt = peak.at; }

// 4. the equity record: every point from the stop bar on carried this trade at its uncorrected value
const netNew = pos.realizedPnl - pos.fees;
const equityRows = q('SELECT rowid AS rid, at, equity, realized, unrealized FROM equity WHERE at>? AND scanner_id IS NULL ORDER BY at', at);
const otherOpen = q("SELECT id, entry_at, exit_at FROM positions WHERE bt=0 AND id<>? AND entry_at IS NOT NULL AND (exit_at IS NULL OR exit_at>?)", id, at);
const oldNetAt = (t: number) => { // this trade's realised net in the old record at time t
  let pnl = 0, fee = 0; for (const f of rowToPosition(before).fills as Fill[]) if (f.at <= t) { pnl += f.pnl ?? 0; fee += f.fee ?? 0; } return pnl - fee;
};
const oldClosedAt = before.exit_at as number | null;
const restated = equityRows.map(e => {
  // unrealised belonged to this trade alone only while no other account trade was open at that point
  const alone = !otherOpen.some(o => o.entry_at <= e.at && (o.exit_at === null || o.exit_at > e.at));
  const stillOpenInOldRecord = oldClosedAt === null || e.at < oldClosedAt;
  if (stillOpenInOldRecord && e.unrealized !== 0 && !alone) throw new Error(`equity point ${new Date(e.at).toISOString()} mixes this trade's open gain with another's; restate it by hand`);
  const realized = e.realized - oldNetAt(e.at) + netNew;
  const unrealized = stillOpenInOldRecord ? 0 : e.unrealized;
  return { rid: e.rid, at: e.at, realized, unrealized, equity: e.equity - e.realized - e.unrealized + realized + unrealized, was: e.equity };
});

const r = pos.riskAmount > 0 ? netNew / pos.riskAmount : 0;
console.log(`#${id} ${row.symbol} ${row.side} ${row.tf}: stop ${pos.sl} first touched in the 1m bar ${new Date(barOpenAt).toISOString()} (open ${barOpen})`);
console.log(`  was: ${before.status} ${before.exit_reason ?? ''} at ${before.exit_price ?? '—'} on ${before.exit_at ? new Date(before.exit_at).toISOString() : '—'}, net ${(before.realized_pnl - before.fees).toFixed(4)}`);
console.log(`  now: closed ${reason} x${qty} at ${fill.price.toFixed(4)} on ${new Date(at).toISOString()}, fill pnl ${fill.pnl.toFixed(4)}, fee ${fill.fee.toFixed(4)}; trade net ${netNew.toFixed(4)} (${r.toFixed(3)}R)`);
console.log(`  removed: ${lateExits.length} fills, ${lateOrders.length} orders, ${latePath.length} path points, ${latePrints.length} target prints; ${lateTrace.length} close trace and ${sample.length} ML sample restated`);
for (const e of restated) console.log(`  equity ${new Date(e.at).toISOString()}: ${e.was.toFixed(2)} -> ${e.equity.toFixed(2)}`);
if (!apply) { console.log('dry run; add --apply to write'); process.exit(0); }

const dir = path.join(DATA_DIR, 'corrections'); fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `outage-stop-${id}-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}.json`);
fs.writeFileSync(file, JSON.stringify({ at: Date.now(), reason: 'stop touched during an outage', stopBar: { openAt: barOpenAt, open: barOpen }, position: before, orders: lateOrders, path: latePath, targetPrints: latePrints, trace: lateTrace, mlSamples: sample, equity: equityRows }, null, 2));

db.exec('BEGIN IMMEDIATE');
try {
  const extra = JSON.parse(before.fills);
  db.prepare('DELETE FROM orders WHERE position_id=? AND at>?').run(id, at);
  const saved = db.prepare('INSERT INTO orders(at, position_id, scanner_id, symbol, side, qty, price, fee, reason, bt, ref_price, bid, ask, quote_at, price_source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(at, id, row.scanner_id, row.symbol, pos.side === 'long' ? 'sell' : 'buy', fill.qty, fill.price, fill.fee, fill.reason, 0, ref, null, null, null, 'outage-correction');
  fill.orderId = Number(saved.lastInsertRowid);
  db.prepare(`UPDATE positions SET status=?, qty_open=?, tp_hit=?, realized_pnl=?, fees=?, exit_at=?, exit_price=?, exit_reason=?, fills=?, peak_r=?, peak_at=?, worst_r=?, worst_at=? WHERE id=?`)
    .run(pos.status, pos.qtyOpen, JSON.stringify(pos.tpHit), pos.realizedPnl, pos.fees, pos.exitAt, pos.exitPrice, pos.exitReason,
      JSON.stringify({ ...extra, fills: pos.fills, peakR: pos.peakR, correction: { kind: 'outage-stop', at: Date.now(), file: path.basename(file) } }), pos.peakR ?? null, pos.peakAt ?? null, pos.worstR ?? null, pos.worstAt ?? null, id);
  db.prepare('DELETE FROM position_path WHERE position_id=? AND at>?').run(id, at);
  db.prepare('INSERT INTO position_path(position_id, at, price, r, sl, event, note) VALUES (?,?,?,?,?,?,?)').run(id, at, fill.price, r, pos.sl, reason, 'stop touched during an outage; closed by correction');
  db.prepare('DELETE FROM paper_target_prints WHERE position_id=? AND at>?').run(id, at);
  for (const t of lateTrace) db.prepare('UPDATE decision_trace SET at=?, reason=?, snapshot=? WHERE id=?').run(at, reason, JSON.stringify({ correction: 'outage-stop', was: { at: t.at, reason: t.reason } }), t.id);
  for (const s of sample) db.prepare('UPDATE ml_samples SET win=?, r=?, pnl=?, exit_reason=?, resolved_at=? WHERE id=?').run(netNew > 0 ? 1 : 0, r, netNew, reason, at, s.id);
  for (const e of restated) db.prepare('UPDATE equity SET equity=?, realized=?, unrealized=? WHERE rowid=?').run(e.equity, e.realized, e.unrealized, e.rid);
  db.exec('COMMIT');
} catch (e) { db.exec('ROLLBACK'); throw e; }
console.log(`applied; the rows as they were are in ${file}. Restart the server.`);
db.close();
