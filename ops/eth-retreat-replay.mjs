// Diagnostic only. Read the exported ETH Paper controls and the ordered,
// checksum-verified execution depth archive. There is no write path to Paper.
import { createReadStream, readFileSync } from 'node:fs';
import { createGunzip, gunzipSync } from 'node:zlib';
import { createInterface } from 'node:readline';
import { initEntryExecution } from '../server/src/paper/entryExecution.ts';
import { Db } from '../server/src/db.ts';
import { rowToPosition } from '../server/src/paper/engine.ts';
import { tradePolicyIdFor } from '../server/src/paper/tradePolicy.ts';
import { DepthRecorder } from '../server/src/execution/depthRecorder.ts';
import { IntrabarFlow } from '../server/src/orderflow/intrabar.ts';
import { OpenTradeMonitor } from '../server/src/research/openTradeMonitor.ts';
import { retreatEvidence } from '../server/src/research/retreatEvidence.ts';
import assert from 'node:assert/strict';

const [, , controls, tape] = process.argv;
const rows = JSON.parse(gunzipSync(readFileSync(controls)).toString());
const db = new Db(':memory:');
initEntryExecution(db);
const entries = rows.positions.filter((r) => r.status === 'closed').sort((a, b) => a.entry_at - b.entry_at);
const first = entries[0].entry_at;
const through = Math.max(...entries.map((r) => r.exit_at));
const monitor = new OpenTradeMonitor(db, first - 1);
const recorder = new DepthRecorder(db, ['ETHUSD'], () => {}, false);
const flow = new IntrabarFlow();
db.transaction(() => {
  for (const table of [
    'trade_policies',
    'scanner_source_versions',
    'positions',
    'entry_execution',
    'entry_fill_evidence',
    'execution_accounting',
    'evidence_flags',
  ]) {
    const names = new Set(db.all('PRAGMA table_info(' + table + ')').map((c) => c.name));
    for (const row of rows[table]) {
      const keys = Object.keys(row);
      assert(keys.every((k) => names.has(k)));
      db.run(
        'INSERT INTO ' + table + ' (' + keys.join(',') + ') VALUES (' + keys.map(() => '?').join(',') + ')',
        ...keys.map((k) => row[k]),
      );
    }
  }
});
const positions = new Map(),
  active = new Map();
const policies = new Map(rows.trade_policies.map((r) => [r.id, JSON.parse(r.snapshot)]));
for (const r of entries) {
  const p = rowToPosition(r);
  assert(p.symbol === 'ETHUSD' && r.bt === 0 && p.entryAt < p.exitAt);
  const policy = policies.get(r.policy_id);
  assert(policy?.id === tradePolicyIdFor(policy));
  const all = p.fills,
    entry = all.filter((f) => f.reason === 'entry');
  assert(entry.length === 1 && entry[0].qty === p.qty && entry[0].at === p.entryAt);
  const intent = rows.paper_exit_intents.filter((x) => x.position_id === p.id);
  const cutoff = Math.min(
    p.exitAt,
    ...intent.map((x) => x.trigger_at),
    ...all.filter((f) => f.qty > 0 && f.reason !== 'entry').map((f) => f.at),
  );
  const trail = p.trailArmedAt;
  const position = {
    ...p,
    status: 'open',
    policy: { ...policy, adoptedAt: r.policy_adopted_at ?? undefined },
    fills: entry,
    sl: p.slOriginal,
    fees: entry[0].fee,
    realizedPnl: 0,
    breakEven: false,
    tpHit: p.tp.map(() => false),
    qtyOpen: p.qty,
    trailArmedAt: undefined,
    trailPeakAt: undefined,
    trailPeakR: undefined,
    peakR: undefined,
    peakAt: undefined,
    worstR: undefined,
    worstAt: undefined,
    exitAt: undefined,
    exitReason: undefined,
    exitPrice: undefined,
  };
  const input = {
    position,
    marketQty: p.qty,
    book: 0,
    scope: 'paper',
    exitPending: false,
    config: policy.paper,
  };
  positions.set(p.id, { input, until: p.exitAt, all, cutoff, trail });
}
let next = 0,
  at = Math.floor(first / 1000) * 1000,
  events = 0,
  reordered = 0,
  last = 0,
  errors = 0;
let previous;
const progress = new Map();
const profiles = [
  monitor.retreatGuard,
  ...monitor.scannerProfit.filter((s) => s.rule.startsWith('scanner-profit-retreat-guard-')),
];
// Sample counters are descriptive only. Read the actual study state after
// observation so the timing and pressure predicates have a single owner.
function stages(p, now) {
  for (const study of profiles) {
    const c = study.rows.get(p.id + ':' + p.entryAt);
    if (!c || c.lastAt !== now || c.lastExecutableAt !== now) continue;
    const key = study.rule + ':' + p.id;
    const x = progress.get(key) ?? {
      position: p.id,
      rule: study.rule,
      peakInBand: false,
      started: false,
      maxPressureMs: 0,
      maxBooks: 0,
    };
    if (c.peakR >= study.profile.minPeakR && c.peakR < 0.5) x.peakInBand = true;
    if (c.adverseSince !== null) {
      x.started = true;
      x.maxPressureMs = Math.max(x.maxPressureMs, now - c.adverseSince);
      x.maxBooks = Math.max(x.maxBooks, c.retreat?.confirmations ?? 0);
    }
    progress.set(key, x);
  }
}

recorder.addCapture((s, kind) => {
  if (kind === 'gap') errors++;
});
function step(now) {
  while (next < entries.length && entries[next].entry_at <= now) {
    const row = entries[next++],
      x = positions.get(row.id);
    monitor.enrollIntrabar(x.input, row.entry_at);
    active.set(row.id, x);
  }
  let depth = recorder.bookAt('ETHUSD', now, 1000);
  if (
    depth &&
    previous &&
    (depth.exchangeAt < previous.exchangeAt ||
      (depth.exchangeAt === previous.exchangeAt && depth.seq < previous.seq))
  )
    depth = null;
  if (depth) previous = { exchangeAt: depth.exchangeAt, seq: depth.seq };
  const f = flow.snapshot('ETHUSD', now);
  for (const [id, x] of active) {
    const input = x.input,
      p = input.position;
    while (x.all[p.fills.length]?.at <= now) {
      const fill = x.all[p.fills.length];
      p.fills.push(fill);
      p.realizedPnl += fill.pnl;
      p.fees += fill.fee;
      if (fill.reason !== 'funding') p.qtyOpen -= fill.qty;
    }
    if (x.until <= now) {
      active.delete(id);
      continue;
    }
    input.marketQty = p.qtyOpen;
    input.exitPending = now >= x.cutoff;
    if (x.trail != null && x.trail <= now) p.trailArmedAt = x.trail;
    monitor.observeIntrabar(input, f, depth, now);
    stages(p, now);
  }
  if (monitor.due(now).length)
    monitor.settle('ETHUSD', depth, now, (id) => active.get(id)?.input.position, true);
}
for await (const l of createInterface({
  input: createReadStream(tape).pipe(createGunzip()),
  crlfDelay: Infinity,
})) {
  const e = JSON.parse(l);
  assert(e.source === 'maker-execution-depth' && e.symbol === 'ETHUSD' && Number.isSafeInteger(e.receivedAt));
  // The Phase 3 export also carries trade prints for resting-target comparisons.
  if (e.kind === 'trade') continue;
  if (e.receivedAt < last) {
    reordered++;
    recorder.disconnect(last);
    continue;
  }
  last = e.receivedAt;
  while (at < last && at <= through + 1000) {
    step(at);
    at += 1000;
  }
  if (at > through + 1000) break;
  if (['snapshot', 'checkpoint', 'update'].includes(e.kind)) recorder.onDepth(e.payload, last);
  else recorder.disconnect(last);
  events++;
  if (events % 100000 === 0) console.error(events, new Date(last).toISOString());
}
assert(last >= through && next === entries.length);
monitor.resolve(through + 60000, true);
let groups = [];
for (let page = 1; ; page++) {
  const view = retreatEvidence(db, through + 60000, {
    book: 0,
    pageSize: 25,
    page,
  });
  assert(!view.truncated && !view.promotionEligible);
  groups.push(...view.groups);
  if (groups.length >= view.totalGroups) break;
  assert(view.groups.length > 0);
}
const trials = db.all(
  "select position_id,rule,trigger_at,ready_at,status,actual_net,net,error from advisory_exits where rule like 'scanner-profit-retreat-guard%'",
);
const cohort = db.all(
  "select rule,position_id,status,json_extract(payload,'$.reason') reason,json_extract(payload,'$.peakR') peak,json_extract(payload,'$.maxDepthGapMs') gap from advisory_intrabar_cohort where rule like 'scanner-profit-retreat-guard%'",
);
console.log(
  JSON.stringify({
    method: 'Historical depth replay only. Never promotion evidence.',
    promotionEligible: false,
    first,
    through,
    events,
    reordered,
    errors,
    stages: [...progress.values()],
    trials,
    cohort,
    groups: groups.filter((g) => g.rule.startsWith('scanner-profit-retreat-guard')),
  }),
);
db.db.close();
