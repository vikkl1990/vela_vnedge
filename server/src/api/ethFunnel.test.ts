import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { ethFunnelReport } from './ethFunnel.ts';
import { FUNNEL_STAGES, funnelReason, funnelStage } from '../../../shared/ethFunnel.ts';

const T = 1_800_000_000_000;
const FRAMES = ['1m', '3m', '5m', '15m', '30m', '1h', '4h'];

test('each recorded action lands in one stage of the funnel', () => {
  const cases: Array<[string | null, string]> = [
    ['opened', 'opened'],
    ['reversed', 'opened'],
    ['pending:resting limit at 1573.05', 'waiting'],
    ['received:awaiting decision', 'waiting'],
    ['rejected:record only: this scanner is recorded, not traded', 'record-only'],
    ['rejected:risk or available margin cannot fund the $50 scanner minimum', 'margin'],
    ['rejected:margin funds only 12% of the intended size (min 50%)', 'margin'],
    ['rejected:margin or leverage cap exhausted', 'margin'],
    ['rejected:risk regime: ATR 0.04% < 0.3%', 'market'],
    ['rejected:risk regime: choppy (efficiency 0.12 < 0.25)', 'market'],
    ['rejected:risk drawdown lock: equity fell 15.0% from its high (limit 15%); unlock by hand', 'risk'],
    ['rejected:risk manual halt (manual)', 'risk'],
    ['rejected:risk daily loss limit reached', 'risk'],
    ['ignored:already in position', 'position'],
    ['rejected:risk re-entry cooldown: ETHUSD stopped by x', 'position'],
    ['rejected:executable price crossed or changed the scanner stop or targets', 'levels'],
    ['rejected:scanner entry did not publish a stop', 'levels'],
    ['rejected:no fill: price did not come back to 1573.05 within 0.0167 15m bars', 'no-fill'],
    ['rejected:ETH entry requires a current live candle close', 'other'],
    [null, 'other'],
  ];
  for (const [action, stage] of cases) assert.equal(funnelStage(action), stage, String(action));
  for (const [, stage] of cases) assert.ok((FUNNEL_STAGES as readonly string[]).includes(stage));
});

test('a reason groups without its numbers and prices', () => {
  assert.equal(
    funnelReason('rejected:margin funds only 12% of the intended size (min 50%)'),
    funnelReason('rejected:margin funds only 31.5% of the intended size (min 50%)'),
  );
  assert.equal(funnelReason('rejected:risk regime: ATR 0.04% < 0.3%'), 'risk regime: ATR # < #');
  assert.equal(funnelReason('ignored:already in position'), 'already in position');
});

test('the report counts the window by stage, timeframe, reason and how entries were filled', () => {
  const db = new Db(':memory:');
  try {
    let bar = 0;
    const signal = (
      scanner: string,
      tf: string,
      action: string,
      at = T,
      positionId: number | null = null,
    ) => {
      const id = db.insertSignal({
        at,
        barTime: T - 60_000 * ++bar,
        scannerId: scanner,
        scannerName: scanner,
        symbol: 'ETHUSD',
        tf,
        kind: 'entry',
        side: 'long',
        price: 100,
        sl: 99,
        tp: [101],
        score: null,
        label: 'L',
        message: '',
        summary: '',
        source: 'alert',
        levelsSource: 'script',
        action,
        positionId,
      })!;
      return id;
    };
    const position = (liquidity: string | null) =>
      Number(
        db.run(
          "INSERT INTO positions(status,scanner_id,scanner_name,symbol,tf,side,qty,qty_open,contract_value,entry_price,entry_at,fills) VALUES('closed','a','a','ETHUSD','1m','long',1,0,0.01,100,?,?)",
          T,
          JSON.stringify({ fills: liquidity ? [{ reason: 'entry', liquidity }] : [] }),
        ).lastInsertRowid,
      );
    signal('rec', '1m', 'rejected:record only: this scanner is recorded, not traded');
    signal('rec', '5m', 'rejected:record only: this scanner is recorded, not traded');
    signal('a', '1m', 'rejected:margin funds only 12% of the intended size (min 50%)');
    signal('a', '1m', 'rejected:margin funds only 40% of the intended size (min 50%)');
    signal('a', '15m', 'rejected:risk regime: ATR 0.04% < 0.3%');
    signal('b', '15m', 'rejected:no fill: price did not come back to 99.5 within 0.03 15m bars');
    signal('b', '1m', 'opened', T, position('maker'));
    signal('b', '1m', 'opened', T, position('taker'));
    signal('b', '1m', 'opened', T, position(null));
    signal('b', '4h', 'pending:resting limit at 99.5');
    signal('old', '1m', 'opened', T - 10 * 3_600_000, position('taker'));
    // another market is not this desk's funnel
    db.run("UPDATE signals SET symbol='BTCUSD' WHERE scanner_id='old' AND 0");

    const r = ethFunnelReport(db, FRAMES, T - 3_600_000, T + 1, T + 1);
    assert.equal(r.collected, 10);
    assert.equal(r.scanners, 3);
    assert.equal(r.eligible, 8);
    assert.deepEqual(
      { ...r.stages },
      {
        'record-only': 2,
        margin: 2,
        risk: 0,
        market: 1,
        levels: 0,
        position: 0,
        'no-fill': 1,
        other: 0,
        waiting: 1,
        opened: 3,
      },
    );
    assert.equal(
      Object.values(r.stages).reduce((a, b) => a + b, 0),
      r.collected,
      'every signal is in exactly one stage',
    );
    assert.deepEqual(
      r.frames.find((f) => f.tf === '1m'),
      { tf: '1m', collected: 6, eligible: 5, opened: 3 },
    );
    assert.deepEqual(
      r.frames.find((f) => f.tf === '4h'),
      { tf: '4h', collected: 1, eligible: 1, opened: 0 },
    );
    assert.deepEqual(r.reasons[0], {
      reason: 'margin funds only # of the intended size (min #)',
      stage: 'margin',
      signals: 2,
    });
    assert.deepEqual(r.entries, { resting: 1, market: 1, unknown: 1 });
  } finally {
    db.db.close();
  }
});
