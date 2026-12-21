import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG } from '../config.ts';
import { Db } from '../db.ts';
import type { App } from '../app.ts';
import type { AgentDecision } from '../../../shared/ethAgents.ts';
import type { IntrabarFlowSnapshot } from '../orderflow/intrabar.ts';
import {
  AGENT_VERSION,
  coalition,
  confirmed,
  evaluate,
  decisionFrame,
  frameAt,
  pressure,
  released,
  voteFor,
  type Vote,
} from './ethAgentPolicy.ts';
import { startAgentReview } from './ethAgentRuntime.ts';
import { attachCalls, loadAgentStudies } from '../isolation/ethAgentJournal.ts';
import { PaperEngine, type EntryContext } from '../paper/engine.ts';
const close = 1800000000000,
  now = close + 5000;
const subject = {
  scanner: 'alpha',
  side: 'long' as const,
  tf: '1m',
  source: '123abc',
  policy: 'a'.repeat(64),
};
const one: Vote = { id: 1, scanner: 'other', tf: '1m', side: 'short', at: now - 2100, close };
const two: Vote = { ...one, id: 2, tf: '5m', scanner: 'second' };
const book = (at = now, n = 3) => ({
  receivedAt: at - 40,
  exchangeAt: at - 60,
  seq: n,
  bids: [{ price: 10, size: 15 }],
  asks: [{ price: 11, size: 45 }],
});
const flow = (at = now) =>
  ({
    at,
    covered: true,
    lastTradeAt: at - 600,
    windows: { s15: { trades: 6, imbalance: -0.6 } },
  }) as IntrabarFlowSnapshot;
const prev = frameAt(now - 1000, book(now - 1000, 2), flow(now - 1000));
const frame = frameAt(now, book(), flow(), prev);
test('CHIEF is causal, excludes self, deduplicates readers and abstains on conflicting votes', () => {
  assert.equal(coalition(subject, [one, two], now).opposed, true);
  for (const b of [
    { ...two, at: now },
    { ...two, scanner: 'alpha' },
    { ...two, scanner: 'other' },
    { ...two, tf: '1m' },
    { ...two, close: close - 300000 },
    { ...two, scanner: 'machine-learning-rsi-ai-classification-ranking-zeiierman' },
  ])
    assert.equal(coalition(subject, [one, b], now).opposed, false);
  assert.equal(coalition(subject, [one, two, { ...two, side: 'long' }], now).opposed, false);
  assert.equal(coalition(subject, [one, two], now, now - 500).opposed, false);
  const s = {
    id: 1,
    scannerId: 'reader',
    symbol: 'ETHUSD',
    kind: 'entry',
    source: 'alert',
    price: 10,
    sl: 9,
    side: 'long',
    at: now - 1,
    barTime: close - 60000,
    tf: '1m',
  };
  assert.ok(voteFor(s, now));
  for (const change of [
    { symbol: 'BTCUSD' },
    { source: 'shape' },
    { sl: 12 },
    { price: null },
    { side: 'short' },
    { barTime: close },
    { at: now + 1 },
  ])
    assert.equal(voteFor({ ...s, ...change }, now), undefined);
});
test('SNIPER uses covered aggressive flow, 10 levels and two distinct books without fee or risk overrides', () => {
  assert.equal(pressure('long', frame, now)?.adverse, true);
  assert.equal(pressure('short', frame, now)?.adverse, false);
  assert.equal(pressure('long', frame, now + 1100), null);
  assert.equal(pressure('long', prev, now - 1000), null);
  const thin = frameAt(
    now,
    { ...book(), bids: [{ price: 10, size: 6 }], asks: [{ price: 11, size: 6 }] },
    flow(),
    prev,
  );
  assert.equal(pressure('long', thin, now)?.rug, true);
  assert.equal(pressure('long', thin, now)?.shill, false);
  assert.equal(pressure('long', frameAt(now, book(), { ...flow(), covered: false }, prev), now), null);
  for (const b of [
    book(now - 1100),
    book(now, 2),
    { ...book(), exchangeAt: now + 1 },
    { ...book(), asks: [{ price: 10, size: 90 }] },
  ])
    assert.equal(frameAt(now, b, flow(), prev), undefined);
});
test('EXIT needs independent post-entry books and new opposition, with no release from a replay', () => {
  const votes = [one, two];
  const a = evaluate(subject, votes, now, frame, close);
  const b = evaluate(
    subject,
    votes,
    now + 1000,
    frameAt(now + 1000, book(now + 1000, 4), flow(now + 1000), frame),
    close,
  );
  assert.ok(confirmed(a, b));
  assert.ok(!confirmed(b, b));
  assert.ok(!confirmed(undefined, b));
  assert.ok(!confirmed(a, { ...b, at: b.at + 2000 }));
  assert.ok(!evaluate(subject, votes, now, frame, now - 500).exit);
  assert.ok(!evaluate(subject, votes, now, undefined, close).exit);
  assert.ok(!released(subject, 'entry') && !released(subject, 'exit'));
});
test('live journal matches entry clock and identity, rolls back with the book and survives a reporting restart', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eth-agent-')),
    file = path.join(dir, 'test.db');
  const db = new Db(file);
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtimeProfile = 'eth-scalping';
  cfg.symbols = ['ETHUSD'];
  cfg.execution.allowProduction = false;
  const paper = new PaperEngine(db, () => cfg);
  const feed = Object.assign(new EventEmitter(), { connected: true });
  const app = {
    paper,
    db,
    config: { get: () => cfg },
    ethScalpingOnly: true,
    feed,
    depthRecorder: { addCapture: () => () => {}, bookAt: () => null },
  } as unknown as App;
  cfg.execution.allowProduction = true;
  assert.equal(startAgentReview(app), undefined);
  cfg.execution.allowProduction = false;
  const stop = startAgentReview(app)!;
  const reader = new Db(file, { readOnly: true });
  t.after(() => {
    stop();
    reader.db.close();
    db.db.close();
    fs.rmSync(dir, { force: true, recursive: true });
  });
  function call(id: number, scannerId: string, tf: string, side: 'long' | 'short') {
    cfg.scanners[scannerId] = {
      enabled: true,
      symbols: ['ETHUSD'],
      timeframes: [tf],
      pairs: [{ symbol: 'ETHUSD', tf }],
      exitMode: 'both',
    };
    const at = Date.now(),
      bar = close - parseInt(tf) * 60000;
    db.run(
      "INSERT INTO signals(id,at,scanner_id,scanner_name,tf,symbol,kind,source,price,sl,side,bar_time,label,message,action) VALUES(?,?,?,'reader',?,'ETHUSD','entry','alert',10,?,?,?,'test','','rejected')",
      id,
      at,
      scannerId,
      tf,
      side === 'long' ? 9 : 11,
      side,
      bar,
    );
    const c = {
      signalId: id,
      at,
      scannerId,
      tf,
      symbol: 'ETHUSD',
      signalBar: { time: bar },
      policy: {
        id: subject.policy,
        sourceHash: subject.source,
        paper: { ethScannerPaper: { executionModel: 'coordinated-depth-v1' } },
      },
    } as EntryContext;
    return paper.agentEntry!(c, side);
  }
  call(1, 'other', '1m', 'short');
  t.mock.timers.tick(1);
  call(2, 'second', '5m', 'short');
  t.mock.timers.tick(1);
  assert.throws(() =>
    db.transaction(() => {
      call(3, 'alpha', '1m', 'long');
      throw Error('rollback');
    }),
  );
  assert.equal(db.get('select signal_id from eth_agent_calls where signal_id=3'), undefined);
  const r = call(3, 'alpha', '1m', 'long');
  assert.equal(r?.chief.opposed, true);
  assert.equal(r?.context, null);
  stop();
  assert.equal(paper.agentEntry, undefined);
  const d = {
    id: 3,
    scanner: 'alpha',
    tf: '1m',
    at: Date.now(),
    side: 'long',
    stage: 'blocked',
  } as AgentDecision;
  const wrong = { ...d, tf: '3m' };
  attachCalls(reader, [wrong], Date.now());
  assert.equal(wrong.review, undefined);
  attachCalls(reader, [d], Date.now());
  assert.deepEqual(d.review?.sideIds, [1, 2]);
  assert.equal(d.review?.eligible, false);
  fs.writeFileSync(
    path.join(dir, 'eth-agent-study.json'),
    JSON.stringify({ version: AGENT_VERSION, promotionEligible: true }),
  );
  assert.equal(loadAgentStudies(dir).size, 0);
});

test('entry refresh uses two independent books and preserves the existing freshness and flow gates', () => {
  const t = now + 970;
  const result = decisionFrame(t, frame, flow(t), () => book(t, 4));
  assert.equal(result?.at, t);
  assert.equal(result?.seq, 4);
  assert(pressure('long', result, t));
  assert.equal(frame?.seq, 3);
  const earlier = now + 500;
  assert.equal(
    decisionFrame(earlier, frame, flow(earlier), () => {
      throw Error('already complete');
    })?.seq,
    3,
  );
  for (const input of [
    null,
    book(t, 3),
    book(t - 1200, 4),
    book(t + 41, 4),
    { ...book(t, 4), receivedAt: t },
    { ...book(t, 4), bids: [] },
  ])
    assert.equal(
      pressure(
        'long',
        decisionFrame(t, frame, flow(t), () => input),
        t,
      ),
      null,
    );
  assert.equal(
    decisionFrame(t, undefined, flow(t), () => book(t, 4)),
    undefined,
  );
  assert.equal(
    decisionFrame(t, frame, flow(now), () => book(t, 4)),
    undefined,
  );
  assert.equal(
    decisionFrame(t + 2000, frame, flow(t + 2000), () => book(t + 2000, 4)),
    undefined,
  );
  assert.equal(
    pressure(
      'long',
      decisionFrame(t, frame, { ...flow(t), covered: false }, () => book(t, 4)),
      t,
    ),
    null,
  );
});
