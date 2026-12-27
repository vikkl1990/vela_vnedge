import { stratSnapshot } from './ethStrat.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ScannerRegistry } from './registry.ts';
import { ethPaperSource, installEthPaperSources } from './ethPaperSources.ts';
import { readPrefix } from './repaint.ts';
import { runJob, type WorkerJob } from '../pine/worker.ts';
import { DeltaRest } from '../delta/rest.ts';

const registry = new ScannerRegistry();
const strat = 'strat-trap-vwap-engine-author-native';
const squeeze = 'adaptive-squeeze-momentum-pro';
const phantom = 'phantom-trend-cloud';
const ids = [squeeze, phantom, strat, 'smarttrend-pro'];

function job(scannerId: string): WorkerJob {
  let seed = 77;
  const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32;
  let last = 1500;
  const bars = Array.from({ length: 480 }, (_, i) => {
    const open = last;
    const close = (last = Math.round(20 * (open + (random() - 0.5) * (i % 80 < 40 ? 1 : 7))) / 20);
    return {
      time: 1797354000000 + i * 60000,
      open,
      high: Math.max(open, close) + random() * 2,
      low: Math.min(open, close) - random() * 2,
      close,
      volume: 20 + 200 * random(),
    };
  });
  return {
    id: 1,
    scannerId,
    symbol: 'ETHUSD',
    tf: '1m',
    bars,
    tickSize: 0.05,
    tailBars: 'all',
    plotTail: 480,
    source: registry.get(scannerId)!.patched,
    timezone: 'America/New_York',
  };
}

test('ETH Paper variants pin exact publications and fail closed on revision drift', () => {
  const copies = ids.map((id) => structuredClone(registry.get(id)!));
  installEthPaperSources(copies);
  for (const s of copies) {
    assert.equal(s.status, 'ok');
    assert.equal(s.source, registry.get(s.id)!.source);
    assert.notEqual(s.patched, registry.get(s.id)!.patched);
    assert.throws(() => ethPaperSource(s.id, s.patched + ' '), /revision/);
  }
  assert.equal(
    createHash('sha256').update(copies[2].patched).digest('hex'),
    'e77c19b4af56ea4c12b6958ecaf690fbff97f7ca31c5459528536b72d2e25604',
  );
  assert.equal(ethPaperSource('other', 'abc'), null);
  const drift = { ...registry.get(strat)!, patched: 'revised' };
  installEthPaperSources([drift]);
  assert.equal(drift.status, 'incompatible');
});

test('STRAT Both allows trigger entries, preserves author trades and explains suppressed triggers', async (t) => {
  t.mock.method(DeltaRest.prototype, 'candles', async () => []);
  const base = job(strat);
  for (const mode of ['Trap Bar', 'Both']) {
    const inputs = {
      entryModeInput: mode,
      enableAlertsInput: true,
      entryAlertInput: true,
      tpBeAlertInput: true,
      slAlertInput: true,
      alertFmtInput: 'JSON',
      minFtcAlignInput: 0,
    };
    const read = async (source: string) => {
      const r = await runJob({ ...base, inputs, source });
      assert.ok(r.ok, r.error);
      const trades = readPrefix(
        r,
        base.bars,
        strat,
        { reader: 3, sources: ['alert'], inputs },
        Infinity,
        source,
      );
      const messages = r.alerts
        .filter((x) => x.type === 'alert' && x.message.startsWith('{'))
        .map((x) => JSON.parse(x.message));
      return {
        trades,
        blocked: messages.filter((x) => x.action?.startsWith('trigger_') && x.entry === undefined),
      };
    };
    const before = await read(base.source);
    const after = await read(ethPaperSource(strat, base.source)!);
    assert.deepEqual(after.trades, before.trades);
    assert.ok(after.blocked.length > 0);
    assert.equal(before.blocked.length, after.blocked.length);
    assert.ok(
      after.blocked.every(
        (x) =>
          x.ethReason?.trim() &&
          (mode === 'Both' ? x.ethReason !== 'trap_only' : x.ethReason === 'trap_only'),
      ),
    );
    const entries = after.trades.filter((e) => e.kind === 'entry');
    assert.ok(entries.length > 0);
    assert.equal(
      entries.some((e) => JSON.parse(e.message).action.startsWith('trigger_')),
      mode === 'Both',
    );
  }
});

test('ETH plans keep signal candles and direction and publish explicit structural stops and 2/4/6R', async (t) => {
  t.mock.method(DeltaRest.prototype, 'candles', async () => []);
  for (const id of [squeeze, phantom]) {
    const base = job(id);
    const read = async (source: string) => {
      const r = await runJob({ ...base, source });
      assert.ok(r.ok, r.error);
      return readPrefix(
        r,
        base.bars,
        id,
        source === base.source ? {} : { sources: ['alert'] },
        Infinity,
        source,
      ).filter((x) => x.kind === 'entry');
    };
    const orig = await read(base.source);
    const plans = await read(ethPaperSource(id, base.source)!);
    assert.ok(plans.length > 0, id);
    assert.deepEqual(
      plans.map((x) => [x.barTime, x.side]),
      orig.map((x) => [x.barTime, x.side]),
    );
    assert.ok(orig.every((x) => !x.sl));
    for (const p of plans) {
      assert.match(p.message, id === squeeze ? /ETH Paper momentum range/ : /ETH Paper cloud edge/);
      assert.ok(p.price && p.sl);
      const dist = p.price - p.sl;
      assert.ok(p.side === 'long' ? dist > 0 : dist < 0);
      assert.equal(p.tp.length, 3);
      p.tp.forEach((tp, i) => assert.ok(Math.abs(tp - (p.price! + 2 * (i + 1) * dist)) < 0.001));
    }
  }
});

test('an invalid edge, including one rounded onto entry, never becomes a trade', async () => {
  const base = job(squeeze);
  base.bars = base.bars.slice(0, 5);
  const fn = ethPaperSource(squeeze, base.source)!
    .split('// ETH Paper structural plan v1')[1]
    .split('if sqzJustReleased')[0];
  const source =
    '//@version=6\nindicator("Reject invalid stop")\n' +
    fn +
    '\nalert(vnPaperPlan(true, close - 0.001, "momentum range"))\nalert(vnPaperPlan(false, close - 2, "cloud edge"))';
  const r = await runJob({ ...base, source });
  assert.ok(r.ok, r.error);
  assert.ok(r.alerts.length > 0);
  assert.ok(r.alerts.every((x) => x.message.includes('invalid structural stop')));
  assert.deepEqual(readPrefix(r, base.bars, squeeze, { sources: ['alert'] }, Infinity, source), []);
});

test('STRAT reads the exact Paper frame, retains the original plan and fails closed on ambiguity', () => {
  const p = {
    scannerId: strat,
    tf: '1m',
    symbol: 'ETHUSD',
    side: 'long',
    id: 443,
    entryAt: 181000,
    signalId: 230,
  };
  const open = [{ ...p, tf: '5m' }],
    pending = [{ ...p, symbol: 'BTCUSD' }];
  const plan = {
    ind: 'STRAT',
    v: '1.9.0',
    action: 'trigger_bull',
    sym: p.symbol,
    tf: '1',
    entry: 115,
    sl: 111,
    tp1: 119,
    tp2: 123,
    tp3: 127,
  };
  const read = () =>
    stratSnapshot(
      { book: 0, openPositions: () => open, pendingEntries: () => pending } as unknown as Parameters<
        typeof stratSnapshot
      >[0],
      {
        get: (_: string, ...args: unknown[]) => {
          assert.deepEqual(args, [230, 443, strat, '1m', 'long']);
          return { bar_time: 60000, message: JSON.stringify(plan) };
        },
      } as unknown as Parameters<typeof stratSnapshot>[1],
      '1m',
      240000,
    );
  assert.equal(read().inputs.vnPaperState, 1);
  pending.push(p);
  assert.equal(read().inputs.vnPaperState, 2);
  pending.pop();
  open.push(p);
  assert.deepEqual(read().inputs, {
    vnPaperState: 3,
    vnPaperStart: 180,
    vnPaperEntry: 115,
    vnPaperSL: 111,
    vnPaperT1: 119,
    vnPaperT2: 123,
    vnPaperT3: 127,
    // No tracker was given: the entry candle's post-fill range is unknown.
    vnPaperHi: 0,
    vnPaperLo: 0,
  });
  plan.sl = 116;
  assert.equal(read().inputs.vnPaperState, 5);
  open.pop();
  assert.equal(read().inputs.vnPaperState, 1);
});

test('STRAT Both tries a qualified pattern once after a failed trap, blocks duplicate entries, and reads held stops', async (t) => {
  t.mock.method(DeltaRest.prototype, 'candles', async () => []);
  const base = job(strat),
    source = ethPaperSource(strat, base.source)!;
  const read = async (
    vnPaperState: number,
    extra: Record<string, number | string | boolean> = {},
    n = 154,
  ) => {
    const bars = base.bars.slice(0, n);
    const inputs = {
      entryModeInput: 'Both',
      enableAlertsInput: true,
      entryAlertInput: true,
      tpBeAlertInput: true,
      slAlertInput: true,
      alertFmtInput: 'JSON',
      minFtcAlignInput: 0,
      vnPaperState,
      ...extra,
    };
    const r = await runJob({ ...base, bars, source, inputs, tailBars: 3 });
    assert.ok(r.ok, r.error);
    return r.alerts
      .filter((x) => x.type === 'alert' && x.time === bars.at(-1)!.time && x.message.startsWith('{'))
      .map((x) => JSON.parse(x.message));
  };
  const trigger = (a: Record<string, string>) => a.action.startsWith('trigger_');
  assert.equal((await read(0)).find(trigger).ethReason, 'active');
  const flat = await read(1);
  const entries = flat.filter((a) => a.entry);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].fallback, true);
  assert.ok(entries[0].sl < entries[0].entry && entries[0].entry < entries[0].tp1);
  assert.equal(entries[0].setupTime, base.bars[152].time);
  assert.equal(flat.find((a) => a.action === 'setup_bull').setupTime, base.bars[153].time);
  assert.equal((await read(1, { entryModeInput: 'Trap Bar' })).find(trigger).ethReason, 'trap_only');
  assert.equal((await read(1, { maxRiskAtrInput: 0.1 })).filter((a) => a.entry).length, 0);
  for (const [state, reason] of [
    [2, 'paper_pending'],
    [5, 'paper_unknown'],
  ] as const) {
    const messages = await read(state);
    assert.equal(messages.find(trigger).ethReason, reason);
    assert.equal(messages.filter((a) => a.entry).length, 0);
  }
  const plan = {
    vnPaperStart: base.bars[153].time / 1000,
    vnPaperEntry: 1800,
    vnPaperSL: 1799,
    vnPaperT1: 1801,
    vnPaperT2: 1802,
    vnPaperT3: 1803,
  };
  const entryCandle = base.bars[153];
  assert.ok(entryCandle.low < 1799, 'the entry candle as a whole trades through the stop');
  // The fill happened inside this candle. Only prices from the fill onwards may stop the trade.
  const crossed = await read(3, { ...plan, vnPaperHi: 1800.5, vnPaperLo: entryCandle.low });
  assert.equal(crossed.find(trigger).ethReason, 'paper_open');
  assert.equal(crossed.find((a) => a.action === 'sl_hit').sl, 1799, 'a crossing after the fill is a stop');
  // Position 50836: the candle's extreme predates the fill; after it the price stayed inside the stop.
  const before = await read(3, { ...plan, vnPaperHi: 1800.5, vnPaperLo: 1799.5 });
  assert.equal(before.find(trigger).ethReason, 'paper_open');
  assert.equal(
    before.find((a) => a.action === 'sl_hit'),
    undefined,
    'a pre-fill extreme is not a stop',
  );
  // The post-fill path was not observed: the script leaves the entry candle to Paper's own stop.
  const unknown = await read(3, plan);
  assert.equal(
    unknown.find((a) => a.action === 'sl_hit'),
    undefined,
  );
  // A target touched after the fill still registers on the entry candle.
  const target = await read(3, { ...plan, vnPaperHi: 1801.5, vnPaperLo: 1799.5 });
  // With break-even on, the script reports a first TP1 touch as its stop moving to entry.
  assert.ok(
    target.some((a) => a.action === 'be'),
    'a post-fill target touch counts',
  );
  assert.ok(!before.some((a) => a.action === 'be'), 'and is not invented when the price never got there');
  const trap = await read(1, {}, 216);
  assert.equal(trap.filter((a) => a.entry).length, 1);
  assert.equal(trap.find(trigger).ethReason, 'trap_priority');
});

test('SmartTrend publishes the same-bar risk plots only on confirmed ETH entry alerts', async (t) => {
  t.mock.method(DeltaRest.prototype, 'candles', async () => []);
  const id = 'smarttrend-pro';
  const j = job(id);
  j.tf = '15m';
  j.bars = j.bars.map((b, i) => ({ ...b, time: 1797354000000 + i * 900000 }));
  const patched = ethPaperSource(id, j.source)!;
  const run = async (source: string, symbol = 'ETHUSD') => {
    const r = await runJob({ ...j, symbol, source });
    assert.ok(r.ok, r.error);
    const events = readPrefix(r, j.bars, id, {}, Infinity, source);
    return { events, plots: r.plots };
  };
  const a = await run(j.source),
    b = await run(patched);
  assert.deepEqual(a.plots, b.plots);
  const alerts = b.events.filter((e) => e.kind === 'entry' && e.source === 'alert');
  assert.deepEqual(new Set(alerts.map((e) => e.side)), new Set(['long', 'short']));
  assert.equal(b.events.length, a.events.length);
  for (const [i, e] of b.events.entries()) {
    const orig = a.events[i];
    if (e.kind !== 'entry' || e.source !== 'alert') {
      assert.deepEqual(e, orig);
      continue;
    }
    assert.equal(orig.sl, undefined);
    assert.equal(e.message.split(' | SL:')[0], orig.message);
    assert.deepEqual({ ...e, message: orig.message, sl: orig.sl, tp: orig.tp }, orig);
    const levels = [e.sl, ...e.tp];
    assert.equal(levels.length, 4);
    for (const [k, title] of ['Stop Loss', 'TP1', 'TP2', 'TP3'].entries()) {
      const v = a.plots.find((p) => p.title === title)?.data.find((d) => d.time === e.barTime)?.value;
      assert.ok(v != null && Math.abs(levels[k]! - v) <= 0.005001, title + ' ' + e.barTime);
    }
  }
  assert.deepEqual((await run(patched, 'BTCUSD')).events, (await run(j.source, 'BTCUSD')).events);
});

test('Ichimoku cloud breaks and retests publish a structural plan on ETH, and a cloud twist is not an entry', async (t) => {
  t.mock.method(DeltaRest.prototype, 'candles', async () => []);
  const id = 'adaptive-ichimoku-nexus';
  const base = job(id);
  // The cloud needs its displacement and lookback before anything can fire.
  let seed = 11;
  const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32;
  let last = 1500;
  base.bars = Array.from({ length: 1500 }, (_, i) => {
    const open = last;
    const drift = Math.sin(i / 45) * 1.2;
    const close = (last = Math.round(20 * (open + drift + (random() - 0.5) * 4)) / 20);
    return {
      time: 1797354000000 + i * 60000,
      open,
      high: Math.max(open, close) + random() * 2,
      low: Math.min(open, close) - random() * 2,
      close,
      volume: 20 + 400 * random() * (i % 7 === 0 ? 3 : 1),
    };
  });
  base.plotTail = 1500;
  const read = async (source: string) => {
    const r = await runJob({ ...base, source });
    assert.ok(r.ok, r.error);
    return {
      alerts: r.alerts.map((a) => a.message),
      entries: readPrefix(r, base.bars, id, { sources: ['alert'] }, Infinity, source).filter(
        (x) => x.kind === 'entry',
      ),
    };
  };
  const orig = await read(base.source);
  const eth = await read(ethPaperSource(id, base.source)!);
  const cloud = (m: string) => /KUMO (BREAK|RETEST)/.test(m);
  assert.ok(orig.alerts.some(cloud), 'the fixture produces cloud setups');
  assert.ok(
    orig.alerts.some((m) => m.includes('KUMO TWIST')),
    'the fixture produces a twist',
  );
  // The author's alerts name the setup and no protection; a twist is context in both.
  assert.ok(orig.entries.filter((x) => cloud(x.message)).every((x) => !x.sl));
  assert.ok([...orig.entries, ...eth.entries].every((x) => !x.message.includes('KUMO TWIST')));
  // On ETH every cloud setup is a plan with a stop across the cloud and 2/4/6R, or is blocked.
  assert.ok(
    eth.alerts.every((m) => !cloud(m)),
    'no cloud alert is left without a plan',
  );
  const plans = eth.entries.filter((x) => x.message.includes('ETH Paper cloud'));
  assert.ok(plans.length > 0);
  for (const p of plans) {
    assert.match(p.message, /^(LONG|SHORT) ETH Paper cloud (break|retest) \|/);
    assert.ok(p.price && p.sl);
    const dist = p.price - p.sl;
    assert.ok(p.side === 'long' ? dist > 0 : dist < 0);
    assert.equal(p.tp.length, 3);
    p.tp.forEach((tp, i) => assert.ok(Math.abs(tp - (p.price! + 2 * (i + 1) * dist)) < 0.001));
  }
  assert.ok(
    eth.entries.every((x) => x.sl),
    'no ETH entry from this scanner lacks a stop',
  );
  // The author's own BUY and SELL entries are unchanged.
  const own = (list: typeof eth.entries) =>
    list
      .filter((x) => /BUY|SELL/.test(x.message) && !x.message.includes('ETH Paper'))
      .map((x) => [x.barTime, x.side, x.sl]);
  assert.deepEqual(own(eth.entries), own(orig.entries));
});

test('TrendCylinder plans follow the chart colour change, not the warm-up or the author shift alerts', async (t) => {
  t.mock.method(DeltaRest.prototype, 'candles', async () => []);
  const id = 'trendcylinder-expo';
  // Quiet around 1500, a jump to 1560 at bar 450, back to 1500 at bar 550, up to 1560 again at bar 620.
  const level = (i: number) => (i < 450 ? 1500 : i < 550 ? 1560 : i < 620 ? 1500 : 1560);
  let seed = 11;
  const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32;
  let last = 1500;
  const bars = Array.from({ length: 700 }, (_, i) => {
    const open = last;
    const close = (last = Math.round(20 * (level(i) + (random() - 0.5))) / 20);
    return {
      time: 1797354000000 + i * 60000,
      open,
      high: Math.max(open, close) + 0.3,
      low: Math.min(open, close) - 0.3,
      close,
      volume: 100,
    };
  });
  const base = { ...job(squeeze), scannerId: id, bars, plotTail: 5, source: registry.get(id)!.patched };
  const read = async (source: string, config: object) => {
    const r = await runJob({ ...base, source });
    assert.ok(r.ok, r.error);
    return readPrefix(r, bars, id, config, Infinity, source).filter((x) => x.kind === 'entry');
  };
  const at = (i: number) => bars[i].time;
  const plans = await read(ethPaperSource(id, base.source)!, { sources: ['alert'] });
  // Nothing while the average true range is still warming up, and nothing in the quiet stretch after it.
  assert.ok(plans.length > 0);
  assert.ok(
    plans.every((p) => p.barTime >= at(450)),
    'no plan before the first real jump',
  );
  const sides = new Map(plans.map((p) => [p.barTime, p.side]));
  assert.equal(sides.get(at(550)), 'short');
  assert.equal(sides.get(at(620)), 'long');
  for (const p of plans) {
    assert.match(p.message, /ETH Paper Zeiierman structure/);
    assert.ok(p.price && p.sl && (p.side === 'long' ? p.sl < p.price : p.sl > p.price));
    assert.equal(p.tp.length, 3);
  }
  // The author's own shift conditions fire only during the warm-up on this series.
  const author = await read(base.source, { sources: ['alertcondition'] });
  assert.ok(author.length > 0 && author.every((x) => x.barTime < at(450)));
});
