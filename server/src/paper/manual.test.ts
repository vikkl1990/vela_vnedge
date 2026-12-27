import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG, ETH_SCANNER_PAPER_FRAMES } from '../config.ts';
import { EntryDepthGate, wireEntryDepth } from '../risk/entryDepth.ts';
import { PaperEngine, type MarketInfo } from './engine.ts';
import {
  MANUAL_SCANNER,
  manualEntryRefusal,
  manualStopRefusal,
  manualTargetRefusal,
  partQty,
} from './manual.ts';

const T = 1800000000000;
const market: MarketInfo = { tickSize: 0.01, contractValue: 0.01 };

/** The ETH Paper desk as the engine tests build it, with no scanner configured: a manual order has none. */
function desk(t: TestContext) {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.ethScannerPaper = { minMarginUsd: 50, maxMarginUsd: 100, minLeverage: 5, maxLeverage: 50 };
  cfg.incubator.paperOnlyCells = ETH_SCANNER_PAPER_FRAMES.map((tf) => ({ symbol: 'ETHUSD', tf }));
  Object.assign(cfg.paper, {
    maxLeverage: 75,
    initialEquity: 1000,
    liquidation: true,
    feeRatePct: 0.05,
    feeTaxPct: 18,
    requireQuote: true,
    useSpread: true,
    latencyMs: 0,
    maxSignalAgeSec: 60,
  });
  cfg.risk.marketGate = { ...cfg.risk.marketGate!, enabled: true, freshDepth: true, maxBookCostPct: 0.1 };
  let now = T,
    bid = 99.99,
    ask = 100;
  const paper = new PaperEngine(db, () => cfg, { now: () => now });
  paper.causalExits = true;
  paper.quotes = { executable: (_symbol, side) => (side === 'buy' ? ask : bid) };
  const gate = new EntryDepthGate({
    cfg: () => cfg,
    now: () => now,
    book: async () => ({
      timestamp: now * 1000,
      buy: [{ price: bid, size: 100000 }],
      sell: [{ price: ask, size: 100000 }],
    }),
  });
  wireEntryDepth(paper, new PaperEngine(db, () => cfg, { book: 2, now: () => now }), gate);
  paper.onTrade('ETHUSD', 100, 1, now, now, undefined, 'buy');
  const order = (over: Partial<Parameters<PaperEngine['manualEntry']>[0]> = {}) =>
    paper.manualEntry({
      symbol: 'ETHUSD',
      tf: '15m',
      side: 'long',
      sl: 99.8,
      tp: [101, 102],
      market,
      ...over,
    });
  return {
    paper,
    order,
    settle: () => {
      now += 10;
      return paper.settleExits(
        'ETHUSD',
        {
          receivedAt: now,
          exchangeAt: now,
          bids: [{ price: bid, size: 100000 }],
          asks: [{ price: ask, size: 100000 }],
        },
        now,
      );
    },
    tick: (price: number, ms = 1000) => {
      now += ms;
      bid = price - 0.01;
      ask = price;
      paper.onTrade('ETHUSD', price, 1, now, now, undefined, 'buy');
    },
  };
}

test('a manual order opens through the same admission as a scanner entry', async (t) => {
  const d = desk(t);
  const result = await d.order();
  assert.equal(result.action, 'opened', result.reason);
  const pos = result.position!;
  assert.equal(pos.scannerId, MANUAL_SCANNER);
  assert.equal(pos.slOriginal, 99.8);
  assert.deepEqual(pos.tp, [101, 102]);
  // The desk's margin rule sizes it; the order carries no size of its own.
  assert.equal((pos.qty * pos.entryPrice * pos.contractValue) / pos.marginLeverage!, 50);
  assert.ok(pos.fees > 0);
});

test('a manual order is refused on a bad shape and by the desk when the cell is already held', async (t) => {
  const d = desk(t);
  assert.match((await d.order({ sl: 100.5 })).reason!, /wrong side/);
  assert.match((await d.order({ tp: [] })).reason!, /one to three targets/);
  assert.equal((await d.order()).action, 'opened');
  const second = await d.order();
  assert.notEqual(second.action, 'opened');
  assert.equal(d.paper.openPositions().length, 1);
});

test('a stop moves only towards the price and a target only where it can still fill', async (t) => {
  const d = desk(t);
  const pos = (await d.order()).position!;
  d.tick(100.4);
  assert.match(d.paper.manualStop(pos.id, 99.5)!, /only be moved towards/);
  assert.match(d.paper.manualStop(pos.id, 100.6)!, /through the current price/);
  assert.equal(d.paper.manualStop(pos.id, 100.1), null);
  d.tick(100.45);
  assert.equal(d.paper.openPositions()[0].sl, 100.1);

  assert.match(d.paper.manualTarget(pos.id, 0, 100.2)!, /through the current price/);
  assert.match(d.paper.manualTarget(pos.id, 0, 102.5)!, /inside the one after/);
  assert.equal(d.paper.manualTarget(pos.id, 0, 100.9), null);
  assert.deepEqual(d.paper.openPositions()[0].tp, [100.9, 102]);
});

test('a part close leaves the rest of the position working', async (t) => {
  const d = desk(t);
  const pos = (await d.order()).position!;
  const whole = pos.qtyOpen,
    part = partQty(whole, 0.5)!;
  d.paper.closeManual(pos.id, 'manual', undefined, part);
  d.settle();
  const left = d.paper.openPositions()[0];
  assert.equal(left.qtyOpen, whole - part);
  assert.equal(left.status, 'open');
});

test('manual rules as plain functions', () => {
  assert.equal(partQty(250, 0.25), 62);
  assert.equal(partQty(1, 0.5), null);
  assert.equal(partQty(10, 1), null);
  assert.equal(manualEntryRefusal('short', 100, 100.3, [99.5, 99]), null);
  assert.match(manualEntryRefusal('short', 100, 100.3, [99, 99.5])!, /in order/);
  const pos = { side: 'short', sl: 101, tp: [99, 98], tpHit: [true, false] } as any;
  assert.equal(manualStopRefusal(pos, 100.5, 100), null);
  assert.match(manualStopRefusal(pos, 101.5, 100)!, /towards/);
  assert.match(manualTargetRefusal(pos, 0, 99.2, 100)!, /already filled/);
  assert.equal(manualTargetRefusal(pos, 1, 98.4, 100), null);
});
