import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import { ScannerRegistry } from '../scanners/registry.ts';
import { chartSource, chartCohorts } from './chartSubjects.ts';
import { chartReceipt, chartWindow } from '../scanners/chartReceipts.ts';
import { sourceHash } from '../paper/fingerprint.ts';
import { planScannerId } from '../paper/executionPlans.ts';
import { PaperEngine } from '../paper/engine.ts';
import { PlanComparisons } from '../paper/planComparisons.ts';
import { CONTRACT_PLANS } from '../../../ops/enable-entry-contract-comparisons.ts';
import { compareChart, chartWindowKey, type ChartObservation } from '../../../shared/chartVerification.ts';
const T = 1800000000000,
  H = 900000,
  id = 'machine-learning-rsi-ai-classification-ranking-zeiierman';
function setup(t: any) {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const cfg = structuredClone(DEFAULT_CONFIG),
    registry = new ScannerRegistry(),
    s = registry.get(id)!;
  cfg.execution.mode = 'paper';
  cfg.scanners[id] = {
    enabled: false,
    symbols: null,
    timeframes: null,
    exitMode: 'both',
    sources: ['shape'],
    labels: ['ST Flip Up'],
    inputs: { 'RSI Length': 14 },
  };
  cfg.executionPlans = structuredClone(CONTRACT_PLANS.filter((p) => p.scannerId === id));
  const paper = new PaperEngine(db, () => cfg, { book: 2, now: () => T }),
    comparisons = new PlanComparisons(
      db,
      () => cfg,
      paper,
      () => sourceHash(s.patched),
    );
  const bars = Array.from({ length: 60 }, (_, i) => ({
    time: T - (60 - i) * H,
    open: 100,
    high: 102,
    low: 98,
    close: 100,
    volume: 100,
  }));
  const input = {
    scannerId: id,
    scannerName: s.name,
    symbol: 'ARIAUSD',
    tf: '15m',
    patched: s.patched,
    since: T - H,
    newLabelKeys: new Set<string>(),
    bars,
    market: { tickSize: 0.01, contractValue: 0.01 },
    at: T,
    refPrice: 100,
    refusal: () => 'test observation only',
    result: {
      id: 1,
      ok: true,
      ms: 2,
      bars: 60,
      lastBarTime: T - H,
      warnings: 0,
      alerts: [],
      shapes: [{ title: 'ST Flip Up', times: [T - H] }],
      labels: [],
      plots: [],
      signalMetadata: 'test-profile',
    },
  };
  const frozen = JSON.stringify(cfg);
  comparisons.observeScan(input);
  assert.equal(JSON.stringify(cfg), frozen);
  const cohorts = db
    .all<any>('SELECT scanner_id,snapshot FROM execution_plan_cohorts')
    .map((r) => ({ id: r.scanner_id, p: JSON.parse(r.snapshot) }));
  return { db, cfg, registry, s, input, comparisons, cohorts };
}
test('one raw scan captures the control entry and candidate abstention under separate frozen reader/cohort identities', (t) => {
  const x = setup(t);
  assert.equal(x.cohorts.length, 2);
  assert.equal(chartCohorts(x.db, 'ARIAUSD', '15m').length, 2);
  assert.deepEqual(chartCohorts(x.db, 'BTCUSD', '15m'), []);
  for (const { id: cohortId, p } of x.cohorts) {
    const receipt = chartReceipt(x.db, cohortId, 'ARIAUSD', '15m')!,
      candidate = p.comparison.role === 'candidate';
    assert.equal(cohortId, planScannerId(p));
    assert.equal(receipt.cohort!.signature, p.signature);
    assert.equal(receipt.signals.length, candidate ? 0 : 1);
    const src = chartSource(x.db, x.registry, x.cfg, cohortId);
    assert.deepEqual(src.cohort, receipt.cohort);
    assert.equal(src.readingHash, receipt.readingHash);
    const o: ChartObservation = {
      scannerId: cohortId,
      symbol: 'ARIAUSD',
      tf: '15m',
      barTime: receipt.barTime,
      sourceHash: src.sourceHash,
      readingHash: src.readingHash,
      cohort: src.cohort,
      inputs: src.inputs,
      timezone: src.timezone,
      inputsChanged: false,
      historyFrom: receipt.historyFrom,
      historyHash: receipt.historyHash,
      historyBars: receipt.bars,
      complete: true,
      values: { 'ST Flip Up': 1 },
      channels: receipt.channels,
      signalMetadata: receipt.signalMetadata,
    };
    assert.equal(compareChart(o, receipt).comparable, true);
    for (const cohort of [
      undefined,
      { ...o.cohort!, signature: 'other' },
      { ...o.cohort!, planId: 'other' },
      { ...o.cohort!, tf: '1h' },
    ])
      assert.equal(compareChart({ ...o, cohort }, receipt).comparable, false);
    assert.equal(compareChart({ ...o, readingHash: 'base-reader' }, receipt).comparable, false);
    assert.notEqual(
      chartWindowKey(receipt),
      chartWindowKey({ ...receipt, historyHash: 'corrected candle data' }),
    );
    assert.deepEqual(chartWindow(x.db, cohortId, 'ARIAUSD', '15m', T - H)!.bars, x.input.bars);
  }
  assert.equal(x.db.get<any>('SELECT count(*) n FROM positions')!.n, 0);
  assert.equal(x.db.get<any>('SELECT count(*) n FROM signals')!.n, 0);
  assert.equal(
    x.db.get<any>('SELECT count(*) n FROM scanner_source_versions')!.n,
    0,
    'chart capture cannot change the execution source ledger',
  );
  assert.equal(
    x.db.get<any>('SELECT count(*) n FROM chart_input_windows')!.n,
    1,
    'both arms share exact primary inputs',
  );
});
test('current config/source changes cannot silently replace a frozen candidate; captured source remains usable', (t) => {
  const x = setup(t),
    candidate = x.cohorts.find((c) => c.p.comparison.role === 'candidate')!;
  const before = chartSource(x.db, x.registry, x.cfg, candidate.id);
  Object.assign(x.cfg.scanners[id], { reader: 1, inputs: { 'RSI Length': 99 }, sides: { Long: 'short' } });
  const changed = { get: () => ({ ...x.s, patched: 'different source' }) };
  assert.equal(chartSource(x.db, { get: () => undefined }, x.cfg, candidate.id).patched, x.s.patched);
  const after = chartSource(x.db, changed, x.cfg, candidate.id);
  assert.deepEqual(after.inputs, before.inputs);
  assert.equal(after.readingHash, before.readingHash);
  assert.equal(after.patched, x.s.patched);
  x.db.run('DELETE FROM chart_input_sources');
  x.db.run('DELETE FROM scanner_source_versions');
  assert.throws(() => chartSource(x.db, changed, x.cfg, candidate.id), /frozen source unavailable/);
  assert.throws(
    () => chartSource(x.db, x.registry, x.cfg, candidate.id + '-unknown'),
    /Unknown comparison cohort/,
  );
  const broken = { ...candidate.p, signature: 'wrong' };
  x.db.run(
    'UPDATE execution_plan_cohorts SET snapshot=? WHERE scanner_id=?',
    JSON.stringify(broken),
    candidate.id,
  );
  assert.throws(() => chartSource(x.db, x.registry, x.cfg, candidate.id), /Incomplete comparison/);
});
