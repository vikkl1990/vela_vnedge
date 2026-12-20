import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../db.ts';
import { PaperEngine } from '../paper/engine.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import { RETREAT_GUARD_PROFILE } from '../research/retreatGuardProfile.ts';
import { scannerProfitRules } from '../research/scannerProfitProfiles.ts';
import { OpenTradeMonitor } from '../research/openTradeMonitor.ts';
import { protectionSample, openProtection } from './ethProtection.ts';
import { agentRoles } from './ethAgentRoles.ts';
import type { AgentDecision } from '../../../shared/ethAgents.ts';
const now = 1800000010000;
const entry = now - 10000;
const d: AgentDecision = {
  id: 1,
  at: entry - 2000,
  scanner: 'reader',
  tf: '1m',
  side: 'long',
  action: 'opened',
  price: 100,
  stop: 98,
  position: 2,
  open: 3,
  stage: 'open',
  net: null,
  fills: [
    { id: 9, at: entry, qty: 3, price: 101, fee: 0.2, waived: false, reason: 'entry', source: 'depth' },
  ],
};
const snapshot = {
  book: 0,
  scope: 'paper',
  id: 2,
  scanner: 'reader',
  symbol: 'ETHUSD',
  tf: '1m',
  policyId: 'policy',
  sourceHash: 'source',
  entryAt: entry,
  entryPrice: 101,
  qty: 3,
  risk: 9,
  stop: 98,
  status: 'watching',
  lastAt: now,
  continuityVersion: 1,
  depthGapSince: null,
  lastExecutableAt: now,
  maxDepthGapMs: 1000,
  peakR: 0.24,
  adverseSince: now - 2000,
  retreat: { confirmations: 2, previousR: 0.11 },
};
const row = {
  status: 'watching',
  payload: JSON.stringify(snapshot),
  policy: 'policy',
  source: 'source',
  qty: 3,
  risk: 9,
  stop: 98,
};
test('EXIT agent only surfaces matched prospective retreat samples with observation time and no order authority', () => {
  const sample = protectionSample(d, row, now)!;
  assert.equal(sample.state, 'confirming');
  assert.match(sample.label, /2 books/);
  const reading = agentRoles(now, now, [], [d], [], new Map([[2, sample]])).roles.find(
    (r) => r.role === 'EXIT',
  )!;
  assert.equal(reading.at, now);
  assert.match(reading.detail, /Retreat study #2.*Peak 0.240R.*0.110R/);
  assert.equal(protectionSample(d, row, now + 12001)?.state, 'unverified');
  for (const patch of [
    { book: 2 },
    { entryAt: entry + 1 },
    { tf: '5m' },
    { scope: 'shadow' },
    { policyId: 'old' },
    { sourceHash: 'changed' },
    { stop: 99 },
    { scanner: 'other' },
    { lastAt: now + 1 },
  ]) {
    assert.equal(
      protectionSample(d, { ...row, payload: JSON.stringify({ ...snapshot, ...patch }) }, now),
      undefined,
    );
  }
  assert.equal(protectionSample({ ...d, stage: 'exiting' }, row, now), undefined);
  assert.equal(protectionSample(d, { ...row, payload: '{' }, now), undefined);
  for (const [n, delay, expected] of [
    [3, 5000, true],
    [2, 5000, false],
    [3, 4999, false],
  ] as const) {
    const trigger = {
      ...snapshot,
      status: 'triggered',
      adverseSince: now - delay,
      retreat: { ...snapshot.retreat, confirmations: n },
    };
    const s = protectionSample(d, { ...row, status: trigger.status, payload: JSON.stringify(trigger) }, now);
    assert.equal(s?.state === 'triggered', expected);
  }
});
test('the isolated API reads the current Paper cohort by rule and entry, rejecting obsolete and adopted observations', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eth-guards-'));
  const file = path.join(dir, 'test.db');
  const w = new Db(file);
  new PaperEngine(w, () => DEFAULT_CONFIG);
  new OpenTradeMonitor(w, now);
  const db = new Db(file, { readOnly: true });
  t.after(() => {
    db.db.close();
    w.db.close();
    fs.rmSync(dir, { force: true, recursive: true });
  });
  const rule = scannerProfitRules(RETREAT_GUARD_PROFILE).rule;
  w.run(
    "INSERT INTO trade_policies(id,strategy_id,source_hash,snapshot) VALUES('policy','reader','source','{}')",
  );
  w.run("INSERT INTO scanner_source_versions(hash,source) VALUES('source','test')");
  w.run(
    `INSERT INTO positions(id,status,scanner_id,scanner_name,symbol,tf,side,qty,qty_open,contract_value,entry_price,entry_at,signal_id,bt,fees,realized_pnl,fills,policy_id,sl_original,risk_amount)
 VALUES(2,'open','reader','Reader','ETHUSD','1m','long',3,3,1,101,?,1,0,.2,0,'{}','policy',98,9)`,
    entry,
  );
  w.run(
    "INSERT INTO advisory_intrabar_cohort(rule,position_id,entry_at,status,payload) VALUES(?,2,?,'watching',?)",
    rule,
    entry,
    row.payload,
  );
  const read = () => db.transaction(() => openProtection(db, [d], now));
  assert.equal(openProtection(w, [d], now).size, 0);
  assert.equal(read().get(2)?.state, 'confirming');
  w.run("UPDATE advisory_intrabar_cohort SET rule='old'");
  assert.equal(read().size, 0);
  w.run('UPDATE advisory_intrabar_cohort SET rule=?', rule);
  w.run('UPDATE positions SET policy_adopted_at=?', now);
  assert.equal(read().size, 0);
  w.run('UPDATE positions SET policy_adopted_at=NULL');
  w.run(
    "UPDATE advisory_intrabar_cohort SET status='unverified',payload=?",
    JSON.stringify({
      ...snapshot,
      status: 'unverified',
      reason: 'Executable depth gap exceeds three seconds',
    }),
  );
  assert.equal(read().get(2)?.state, 'unverified');
  w.run("INSERT INTO evidence_flags VALUES(2,?,'quarantined','review','test',?)", entry, now);
  assert.equal(read().size, 0);
});
