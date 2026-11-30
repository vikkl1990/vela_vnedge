import test from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import { SignalInbox } from '../scanners/inbox.ts';
import {
  CandidateSelectionStudy,
  chooseCandidate,
  restingSelection,
  selectionStudyView,
  type SelectionObservation,
} from './candidateSelection.ts';
const T = 1800000000000;
const candidate = (id: number, feeR = 0.1): SelectionObservation => ({
  key: `key-${id}`,
  signalId: id,
  scannerId: `s${id}`,
  symbol: 'BTCUSD',
  tf: '15m',
  side: 'long',
  closeAt: T,
  receivedAt: T + 100,
  readyAt: T + 200,
  deadline: T + 60000,
  environment: 'fixed-risk',
  policyId: `policy-${id}`,
  sourceHash: 'source',
  fingerprint: 'reading',
  feeR,
  unavailable: null,
});
function fixture(t: any) {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  new SignalInbox(db);
  return { db, study: new CandidateSelectionStudy(db) };
}
test('shadow cost choice uses only ready known inputs; no future outcomes, late candidates or stale geometry', () => {
  const a = candidate(1, 0.12),
    b = candidate(2, 0.08),
    late = { ...candidate(3, 0.01), readyAt: T + 3000 };
  assert.equal(chooseCandidate([a, b, late], T + 2200)?.signalId, 2);
  assert.equal(chooseCandidate([{ ...b, unavailable: 'stale quote' }, a], T + 2200)?.signalId, 1);
  assert.equal(chooseCandidate([{ ...b, deadline: T + 2000 }], T + 2200), null);
  assert.equal(chooseCandidate([{ ...b, sourceHash: null }], T + 2200), null);
  assert.deepEqual(
    chooseCandidate([a, { ...b, feeR: 0.12 }], T + 2200),
    chooseCandidate([{ ...b, feeR: 0.12 }, a], T + 2200),
  );
});
test('sealed prospective cohort survives restart and cannot acquire later prices, winners or members', (t) => {
  const { db, study } = fixture(t);
  const a = candidate(1, 0.12),
    b = candidate(2, 0.08);
  study.collect(a);
  study.collect(b);
  study.seal(T + 2100);
  assert.equal(selectionStudyView(db).windows, 0);
  study.seal(T + 2300);
  let w = selectionStudyView(db);
  assert.equal(w.recent[0].candidateSignalId, 2);
  const again = new CandidateSelectionStudy(db);
  again.collect({ ...a, feeR: 0.001 });
  again.collect({ ...candidate(3, 0.0001), readyAt: T + 4000 });
  again.seal(T + 5000);
  w = selectionStudyView(db);
  assert.equal(w.recent[0].candidateSignalId, 2);
  assert.equal(w.recent[0].candidates, 2);
  assert.equal(w.comparablePortfolioReplays, 0);
  assert.equal(w.verdict, 'not-proven');
  assert.equal(w.paperSelectionChanged, false);
  assert.equal(w.promotionEligible, false);
  assert.equal(db.get<any>('SELECT count(*) n FROM orders').n, 0);
  assert.equal(db.get<any>('SELECT count(*) n FROM positions').n, 0);
  assert.equal(db.get<any>('SELECT count(*) n FROM evidence_flags').n, 0);
});
test('risk environment and side form separate cohorts, oversized inputs are not cherry-picked', (t) => {
  const { db, study } = fixture(t);
  study.collect(candidate(1));
  study.collect({ ...candidate(2), side: 'short' });
  study.collect({ ...candidate(3), environment: 'other-risk' });
  for (let i = 4; i < 261; i++) study.collect(candidate(i, 0.01));
  study.seal(T + 2500);
  const view = selectionStudyView(db);
  assert.equal(view.windows, 3);
  assert.equal(view.recent.find((w) => w.candidates > 256)?.candidateSignalId, null);
});
test('control uses durable original admission by cutoff, never later opened action or retrospective signals', (t) => {
  const { db, study } = fixture(t);
  study.collect(candidate(1, 0.12));
  study.collect(candidate(2, 0.08));
  const signal = (id: number, action: string) =>
    db.run(
      `INSERT INTO signals(id,at,bar_time,scanner_id,scanner_name,symbol,tf,kind,side,label,message,source,action) VALUES(?,?,?,'s','S','BTCUSD','15m','entry','long',?,'','alert',?)`,
      id,
      T + 100,
      T,
      `label-${id}`,
      action,
    );
  signal(1, 'opened');
  signal(2, 'rejected:risk burst');
  for (const [id, outcome, completed] of [
    [1, 'opened', T + 500],
    [2, 'rejected:risk burst', T + 700],
  ] as const)
    db.run(
      "INSERT INTO signal_inbox(event_key,signal_id,kind,received_at,state,completed_at,outcome) VALUES(?,?,'entry',?,'done',?,?)",
      `key-${id}`,
      id,
      T + 100,
      completed,
      outcome,
    );
  study.seal(T + 2500);
  const v = selectionStudyView(db);
  assert.equal(v.recent[0].controlSignalId, 1);
  assert.equal(v.changedChoices, 1);
  assert.equal(v.verdict, 'not-proven');
  db.run("UPDATE signals SET action='opened' WHERE id=2");
  assert.equal(selectionStudyView(db).recent[0].controlSignalId, 1);
});

test('research resting-entry exclusions match the specific cell, never the entire configured universe', () => {
  const paper = structuredClone(DEFAULT_CONFIG.paper);
  paper.limitEntry = { enabled: false, tfs: [], books: [], atr: 0, bars: 1 };
  paper.reclaimTrials = [{ enabled: true, scannerId: 'other', symbol: 'INITUSD', tf: '15m' } as any];
  assert.equal(restingSelection(paper, { scannerId: 's', symbol: 'BTCUSD', tf: '15m' }), false);
  assert.equal(restingSelection(paper, { scannerId: 'other', symbol: 'INITUSD', tf: '15m' }), true);
});

test('an unsealed window crossing a restart is a coverage gap, never a complete hypothetical choice', (t) => {
  const { db, study } = fixture(t);
  study.collect(candidate(1, 0.1));
  study.collect(candidate(2, 0.05));
  const restarted = new CandidateSelectionStudy(db);
  restarted.seal(T + 2500);
  const view = selectionStudyView(db);
  assert.equal(view.recent[0].candidateSignalId, null);
  assert.match(view.recent[0].status, /restart gap/);
  assert.equal(view.verdict, 'not-proven');
});
