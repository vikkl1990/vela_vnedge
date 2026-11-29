import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAlert,
  extractEvents,
  shapeSide,
  describeEvent,
  directionalTitle,
  conditionExit,
} from './extractor.ts';

const A = (message: string, time = 1_000) => ({ barIndex: 10, time, type: 'alert' as const, message });

test('parses a full LONG entry with SL and TP1-3', () => {
  const ev = parseAlert(
    A(
      '🟢 LONG | DELTA:BTCUSD | TF: 15 | Price: 78777.5 | SL: 78402 | TP1: 79152.2 | TP2: 79527 | TP3: 79901 | R:R: 1 | Score: 77',
    ),
  );
  assert.equal(ev?.kind, 'entry');
  assert.equal(ev?.side, 'long');
  assert.equal(ev?.price, 78777.5);
  assert.equal(ev?.sl, 78402);
  assert.deepEqual(ev?.tp, [79152.2, 79527, 79901]);
  assert.equal(ev?.score, 77);
});

test('parses SELL variants and graded labels', () => {
  const ev = parseAlert(
    A(
      '🔴 SELL [Medium] | DELTA:BTCUSD | 15 | Entry: 79727.5 | SL: 80100 | TP1: 79683.5 | TP2: 79500 | TP3: 79200',
    ),
  );
  assert.equal(ev?.kind, 'entry');
  assert.equal(ev?.side, 'short');
  assert.equal(ev?.price, 79727.5);
  assert.equal(ev?.sl, 80100);
  const ev2 = parseAlert(
    A(
      '🔴 BEAR BREAKOUT | DELTA:BTCUSD | TF: 15 | Price: 76801.0 | SL: 77200 | TP1: 76500 | TP2: 76200 | TP3: 75900',
    ),
  );
  assert.equal(ev2?.kind, 'entry');
  assert.equal(ev2?.side, 'short');
  const ev3 = parseAlert(
    A(
      '🟢 SWEEP BUY | DELTA:BTCUSD | ID: 2 | TF: 15 | Price: 77980.5 | Pool: 1/3 | SL: 77670 | TP1: 78200 | TP2: 78400 | TP3: 78600 | R:R: 2',
    ),
  );
  assert.equal(ev3?.side, 'long');
  assert.equal(ev3?.tp.length, 3);
  const ev4 = parseAlert(A('🟢 LONG | DELTA:BTCUSD | 15 | $78373.5 | ML:48.5 | SL:77459.0'));
  assert.equal(ev4?.kind, 'entry');
  assert.equal(ev4?.price, 78373.5);
  assert.equal(ev4?.sl, 77459);
  const ev5 = parseAlert(
    A('🔴 SHORT ABCD | DELTA:BTCUSD | TF: 15 | Entry: 77233.0 | TP: 76800 | SL: 77500 | Score: 80'),
  );
  assert.equal(ev5?.side, 'short');
  assert.deepEqual(ev5?.tp, [76800]);
});

test('classifies exits', () => {
  assert.equal(parseAlert(A('🛑 SL HIT | DELTA:BTCUSD | Long | Entry: 78777.5 | SL: 78402'))?.exitType, 'sl');
  assert.equal(parseAlert(A('🎯🎯 TP2 HIT | DELTA:BTCUSD | TP2: 78171.7'))?.exitType, 'tp2');
  assert.equal(parseAlert(A('🏆 TP3_HIT | DELTA:BTCUSD | 78906.5'))?.exitType, 'tp3');
  assert.equal(
    parseAlert(A('🛡️ BE STOP-OUT | DELTA:BTCUSD | Long | Entry: 78777.5 | SL: 78777.5'))?.exitType,
    'be',
  );
  assert.equal(parseAlert(A('⚖️ BE_EXIT | DELTA:BTCUSD | 79698.0'))?.exitType, 'be');
  const rev = parseAlert(A('🔄 REVERSAL → LONG | DELTA:BTCUSD | TF: 15 | Closed before TP1 (loss)'));
  assert.equal(rev?.kind, 'exit');
  assert.equal(rev?.exitType, 'flip');
  assert.equal(rev?.side, 'short');
  const be = parseAlert(A('🛡️ BREAK-EVEN | DELTA:BTCUSD | SL moved to entry: 78777.5'));
  assert.equal(be?.kind, 'info');
  const slc = parseAlert(A('❌ SL HIT — TRADE CLOSED | DELTA:BTCUSD | TF: 15 | Level: 79300 | P&L: -1.2'));
  assert.equal(slc?.kind, 'exit');
  assert.equal(slc?.exitType, 'sl');
});

test('info-only alerts are not entries', () => {
  for (const m of [
    '🟡 PATTERN DETECTED | DELTA:BTCUSD | TF: 15 | Price: 77294.0',
    '🟡 ENTRY ZONE | DELTA:BTCUSD | TF: 15 | Price: 78196.0',
    '🟢 NFE Volume Inflow | DELTA:BTCUSD | TF: 15 | Price: 77803',
    '🟢 FVG Retest | DELTA:BTCUSD | 78675.5',
    '🟢 BOS | DELTA:BTCUSD | 78675.5',
    '⬆ VA BREAKOUT UP | DELTA:BTCUSD | TF: 15 | Closed above VAH 78000 @ 78100',
  ]) {
    assert.equal(parseAlert(A(m))?.kind, 'info', m);
  }
  assert.equal(parseAlert(A('🟢 OTE Entry | DELTA:BTCUSD | 78675.5'))?.kind, 'entry');
});

test('parses SATS machine format', () => {
  const e1 = parseAlert(
    A(
      'SATS DELTA:BTCUSD 15 | flip_exit LONG @ 78000 (FLIP) | trade_closed LONG @ 78000 (FLIP) | sell SHORT @ 78000 (Price band break)',
    ),
  );
  assert.equal(e1?.kind, 'entry');
  assert.equal(e1?.side, 'short');
  assert.equal(e1?.price, 78000);
  const e2 = parseAlert(A('SATS DELTA:BTCUSD 15 | tp1_hit LONG @ 79000 (Partial limit fill)'));
  assert.equal(e2?.kind, 'exit');
  assert.equal(e2?.exitType, 'tp1');
  assert.equal(e2?.side, 'long');
  const e3 = parseAlert(
    A('SATS DELTA:BTCUSD 15 | sl_hit SHORT @ 79000 (Stop) | trade_closed SHORT @ 79000 (SL)'),
  );
  assert.equal(e3?.exitType, 'sl');
});

test('shape fallback and dedupe against alerts', () => {
  assert.equal(shapeSide('Buy Signal'), 'long');
  assert.equal(shapeSide('Short'), 'short');
  assert.equal(shapeSide('Bull Cross'), 'long');
  assert.equal(shapeSide('Trend Up'), 'long');
  const evs = extractEvents(
    [A('🟢 BUY | DELTA:BTCUSD | TF: 15 | Price: 100 | Score: 50', 5000)],
    [
      { title: 'Buy Signal', times: [5000, 6000] },
      { title: 'Sell Signal', times: [7000] },
    ],
  );
  assert.equal(evs.length, 3);
  assert.equal(evs[0].source, 'alert');
  assert.equal(evs[1].source, 'shape');
  assert.equal(evs[2].side, 'short');
  const since = extractEvents([], [{ title: 'Buy', times: [1, 2, 3] }], { sinceBarTime: 3 });
  assert.equal(since.length, 1);
});

test('parses STRAT JSON webhook alerts', () => {
  const e = parseAlert(
    A(
      '{"ind":"STRAT","v":"1.9.0","sym":"BTCUSD","tf":"15","action":"trigger_bull","pattern":"2-1-2","price":80432.5,"entry":80474.5,"sl":80347,"tp1":80600,"tp2":80700,"tp3":80800,"regime":2}',
    ),
  );
  assert.equal(e?.kind, 'entry');
  assert.equal(e?.side, 'long');
  assert.equal(e?.price, 80474.5);
  assert.equal(e?.sl, 80347);
  assert.deepEqual(e?.tp, [80600, 80700, 80800]);
  const s = parseAlert(
    A('{"ind":"STRAT","action":"setup_bull","pattern":"3-1-2","price":80432.5,"trig":80474.5,"stop":80347}'),
  );
  assert.equal(s?.kind, 'info');
  const bare = parseAlert(A('{"ind":"STRAT","action":"trigger_bear","pattern":"2-1-2","price":80432.5}'));
  assert.equal(bare?.kind, 'info');
  const x = parseAlert(
    A('{"ind":"STRAT","action":"sl_hit","entry":80474.5,"sl":80347,"dir":"long","be_stop":false}'),
  );
  assert.equal(x?.kind, 'exit');
  assert.equal(x?.exitType, 'sl');
  assert.equal(x?.side, 'long');
  const t3 = parseAlert(
    A('{"ind":"STRAT","action":"tp3_close","entry":1,"level":2,"dir":"short","result":"win"}'),
  );
  assert.equal(t3?.exitType, 'tp3');
  assert.equal(t3?.price, 2);
});

test('describeEvent produces readable summaries', () => {
  const e = parseAlert(
    A(
      '🟢 LONG | DELTA:BTCUSD | TF: 15 | Price: 78777.5 | SL: 78402 | TP1: 79152.2 | TP2: 79527 | TP3: 79901 | R:R: 1 | Score: 77',
    ),
  )!;
  assert.equal(
    describeEvent(e),
    'LONG entry at 78,777.5 · stop 78,402 · targets 79,152.2 / 79,527 / 79,901 · score 77',
  );
  const x = parseAlert(A('🎯🎯 TP2 HIT | DELTA:BTCUSD | TP2: 78171.7'))!;
  assert.equal(describeEvent(x), 'Take-profit 2 hit at 78,171.7');
  const j = parseAlert(
    A(
      '{"ind":"STRAT","v":"1.9.0","sym":"ETHUSD","tf":"15","action":"setup_bull","pattern":"2-1-2 Rev","price":2574.7,"trig":2577.05,"stop":2571.35,"ftc":"30+1H-4H-D+W-M+"}',
    ),
  )!;
  assert.equal(
    describeEvent(j),
    'STRAT: setup bull · pattern 2-1-2 Rev · price 2,574.7 · trigger 2,577.05 · stop 2,571.35 · HTF continuity 30+1H-4H-D+W-M+',
  );
  const i = parseAlert(A('🟢 POC CROSS UP | DELTA:BTCUSD | TF: 15 | Price: 80432.5'))!;
  assert.equal(describeEvent(i), 'POC CROSS UP · price 80432.5');
  const sh = extractEvents([], [{ title: 'Bull Cross', times: [1] }])[0];
  assert.equal(
    describeEvent(sh),
    'LONG entry · (Bull Cross marker drawn by the script; stop/targets from ATR)',
  );
});

test('alertcondition titles and directional shapes become entries (LuxAlgo style)', () => {
  assert.equal(directionalTitle('Bullish Internal OB Breakout'), 'long');
  assert.equal(directionalTitle('Downward Breakout'), 'short');
  assert.equal(directionalTitle('Equal Highs'), undefined);
  assert.equal(directionalTitle('Bullish Divergence'), undefined);
  assert.equal(shapeSide('Upper Break'), 'long');
  assert.equal(shapeSide('Lower Break'), 'short');
  assert.equal(shapeSide('plot'), undefined);
  const ac = (title: string, time: number) => ({
    barIndex: 1,
    time,
    type: 'alertcondition' as const,
    title,
    message: title,
  });
  const evs = extractEvents(
    [
      ac('Bullish Internal OB Breakout', 10),
      ac('Equal Lows', 10),
      ac('Downward Breakout', 20),
      A('🟢 LONG | DELTA:BTCUSD | TF: 15 | Price: 100 | SL: 90', 30),
      ac('Bullish OB', 30),
    ],
    [],
  );
  assert.deepEqual(
    evs.map((e) => [e.source, e.side, e.barTime]),
    [
      ['alertcondition', 'long', 10],
      ['alertcondition', 'short', 20],
      ['alert', 'long', 30],
    ],
  );
  assert.match(describeEvent(evs[0]), /script condition/);
  // a BOS or CHoCH condition is context, the same as a BOS alert() (decision 73) — unless the allow-list names it
  assert.deepEqual(
    extractEvents([ac('Internal Bullish CHoCH', 10), ac('Internal Bearish BOS', 20)], []).filter(
      (e) => e.kind === 'entry',
    ),
    [],
  );
  assert.deepEqual(
    extractEvents([ac('Internal Bullish CHoCH', 10), ac('Internal Bearish BOS', 20)], [], {
      labels: ['Internal Bearish BOS'],
    }).map((e) => [e.kind, e.side]),
    [['entry', 'short']],
  );
});

test('exit prices use the hit level, never the contextual entry price', () => {
  assert.equal(parseAlert(A('🛑 SL HIT | Long | Entry: 100 | SL: 95'))?.price, 95);
  assert.equal(parseAlert(A('🛑 SL HIT | Short | Entry: 100 | SL: 105'))?.price, 105);
  assert.equal(parseAlert(A('🎯 TP2 HIT | Entry: 100 | TP2: 110'))?.price, 110);
  assert.equal(parseAlert(A('🛡️ BE STOP-OUT | Entry: 100 | SL: 100'))?.price, 100);
  assert.equal(parseAlert(A('STOP HIT | Ref entry: 100'))?.price, undefined);
  assert.equal(parseAlert(A('TARGET REACHED | Ref entry: 100 | Target: 110'))?.price, 110);
  assert.equal(parseAlert(A('TRADE CLOSED | Entry: 100 | Price: 103'))?.price, 103);
});

test('non-string alertcondition titles do not crash extraction', () => {
  const weird = {
    barIndex: 1,
    time: 10,
    type: 'alertcondition' as const,
    title: 42 as unknown as string,
    message: 'Bullish Break',
  };
  const evs = extractEvents([weird], []);
  assert.equal(evs.length, 0); // "42" has no direction → no entry, and no throw
  const ok = extractEvents(
    [
      {
        barIndex: 1,
        time: 20,
        type: 'alertcondition' as const,
        title: undefined as unknown as string,
        message: 'Bearish Breakout',
      },
    ],
    [],
  );
  assert.equal(ok[0]?.side, 'short');
});

test('strategy() fills reported by the worker become entries and exits', () => {
  const ev = extractEvents(
    [
      {
        barIndex: 10,
        time: 10_000,
        type: 'alert',
        title: 'strategy',
        message: 'STRATEGY entry long @ 101.5',
      },
      { barIndex: 14, time: 14_000, type: 'alert', title: 'strategy', message: 'STRATEGY exit long @ 104' },
      { barIndex: 20, time: 20_000, type: 'alert', title: 'strategy', message: 'STRATEGY entry short @ 99' },
    ] as any,
    [],
  );
  assert.deepEqual(
    ev.map((e) => [e.kind, e.side, e.price]),
    [
      ['entry', 'long', 101.5],
      ['exit', 'long', 104],
      ['entry', 'short', 99],
    ],
  );
  assert.equal(ev[1].exitType, 'close');
});

test('sources limits which channels may open a trade; exits and info from alert() always pass', () => {
  const alerts = [
    {
      barIndex: 1,
      time: 1000,
      type: 'alert' as const,
      message: '🟢 LONG | BTCUSD | 15m | Price: 100 | SL: 95 | TP1: 110',
    },
    { barIndex: 2, time: 2000, type: 'alertcondition' as const, title: 'Bullish Breakout', message: '' },
    { barIndex: 3, time: 3000, type: 'alert' as const, message: '🛑 SL HIT | BTCUSD' },
  ];
  const shapes = [{ title: 'Buy', times: [4000] }];
  const all = extractEvents(alerts, shapes);
  assert.deepEqual(
    all.filter((e) => e.kind === 'entry').map((e) => e.source),
    ['alert', 'alertcondition', 'shape'],
  );
  const only = extractEvents(alerts, shapes, { sources: ['alert'] });
  assert.deepEqual(
    only.map((e) => [e.kind, e.source]),
    [
      ['entry', 'alert'],
      ['exit', 'alert'],
    ],
  );
  assert.deepEqual(
    extractEvents(alerts, shapes, { sources: ['shape'] })
      .filter((e) => e.kind === 'entry')
      .map((e) => e.source),
    ['shape'],
  );
});

test('Self-Aware Trend System webhook packet: the entry carries its own stop and targets; hits become exits', () => {
  const pkt = (events: any[]) => ({
    barIndex: 5,
    time: 5000,
    type: 'alert' as const,
    message: JSON.stringify({
      schema: 'sats.events.v2',
      version: '2',
      ticker: 'DELTA:BTCUSD',
      tf: '15',
      bar_time: 5000,
      events,
    }),
  });
  const entry = parseAlert(
    pkt([
      {
        event: 'buy',
        side: 'long',
        fill_price: 100.5,
        close_price: 100.4,
        sl: 95,
        tp1: 105,
        tp2: 110,
        tp3: 115,
        reason: 'Price band break',
      },
    ]),
  )!;
  assert.equal(entry.kind, 'entry');
  assert.equal(entry.side, 'long');
  assert.equal(entry.price, 100.5);
  assert.equal(entry.sl, 95);
  assert.deepEqual(entry.tp, [105, 110, 115]);
  const stopThenEntry = parseAlert(
    pkt([
      { event: 'sl_hit', side: 'short', fill_price: 99 },
      { event: 'buy', side: 'long', fill_price: 99.2, sl: 94, tp1: 104 },
    ]),
  )!;
  assert.equal(stopThenEntry.kind, 'entry', 'a bar with a stop and a new entry reads as the entry');
  const tp = parseAlert(pkt([{ event: 'tp2_hit', side: 'long', fill_price: 110 }]))!;
  assert.equal(tp.kind, 'exit');
  assert.equal(tp.exitType, 'tp2');
  assert.equal(tp.price, 110);
  assert.equal(parseAlert(pkt([{ event: 'char_flip', side: 'long' }])), null);
});

test('Fibonacci Structure Engine 2.1 packet: buy/sell carry entry, stop and target; target/invalidated/expired are exits; replaced is nothing', () => {
  const pkt = (events: any[]) => ({
    barIndex: 9,
    time: 9000,
    type: 'alert' as const,
    message: JSON.stringify({
      schema_version: 2,
      indicator_version: '2.1.0',
      ticker: 'DELTA:ETHUSD',
      tf: '15',
      bar_time: 9000,
      price: 2457.65,
      events,
    }),
  });
  const entry = parseAlert(
    pkt([
      {
        type: 'buy',
        direction: 1,
        level: 2457.65,
        state: 3,
        trigger: 'choch_retest',
        entry: 2457.65,
        invalidation: 2436,
        stop: 2435.25,
        target: 2476.3,
      },
    ]),
  )!;
  assert.equal(entry.kind, 'entry');
  assert.equal(entry.side, 'long');
  assert.equal(entry.price, 2457.65);
  assert.equal(entry.sl, 2435.25);
  assert.deepEqual(entry.tp, [2476.3]);
  assert.match(entry.label!, /LONG choch_retest/);
  const sell = parseAlert(
    pkt([
      { type: 'replaced', direction: -1, state: 8 },
      { type: 'sell', direction: -1, entry: 100, stop: 103, target: 94, trigger: 'bos_retest' },
    ]),
  )!;
  assert.equal(sell.kind, 'entry');
  assert.equal(sell.side, 'short');
  assert.equal(sell.sl, 103);
  const tgt = parseAlert(pkt([{ type: 'target', direction: 1, level: 2476.3, state: 6 }]))!;
  assert.equal(tgt.kind, 'exit');
  assert.equal(tgt.exitType, 'tp1');
  assert.equal(tgt.side, 'long');
  assert.equal(tgt.price, 2476.3);
  assert.equal(parseAlert(pkt([{ type: 'invalidated', direction: -1, state: 4 }]))!.exitType, 'sl');
  assert.equal(parseAlert(pkt([{ type: 'expired', direction: 1, state: 5 }]))!.exitType, 'close');
  assert.equal(parseAlert(pkt([{ type: 'replaced', direction: 1, state: 8 }])), null);
});

test('labels: an allow-list keeps only the entries whose label starts with one of its items; exits and info pass', () => {
  const alerts = [
    { barIndex: 1, time: 60_000, type: 'alert' as const, message: '🟢 BREAK UP | X (15) break above zone' },
    {
      barIndex: 2,
      time: 120_000,
      type: 'alert' as const,
      message: '🔴 BREAK DOWN | X (15) break below zone',
    },
    { barIndex: 3, time: 180_000, type: 'alert' as const, message: 'TP1 HIT | X (15)' },
  ];
  const shapes = [
    { title: 'Bull Spike', times: [240_000] },
    { title: 'Bear Spike', times: [300_000] },
  ];
  const all = extractEvents(alerts, shapes);
  assert.equal(all.filter((e) => e.kind === 'entry').length, 4);
  const kept = extractEvents(alerts, shapes, { labels: ['🟢 break up', 'bull spike'] });
  assert.deepEqual(
    kept.filter((e) => e.kind === 'entry').map((e) => e.label),
    all.filter((e) => e.kind === 'entry' && /BREAK UP|Bull Spike/.test(String(e.label))).map((e) => e.label),
  );
  assert.ok(
    kept.some((e) => e.kind === 'exit'),
    'exits still pass',
  );
  assert.equal(
    extractEvents(alerts, shapes, { labels: [] }).filter((e) => e.kind === 'entry').length,
    4,
    'empty list = every label',
  );
  const inv = extractEvents(alerts, shapes, { labels: ['bull spike'], invert: true }).filter(
    (e) => e.kind === 'entry',
  );
  assert.deepEqual(
    inv.map((e) => [e.side, e.label]),
    [['short', 'Bull Spike (inverted)']],
    'inverted: the kept entry trades the other way and says so',
  );
});

test('edge: a condition or shape true on consecutive bars is one entry on the first bar of the run', () => {
  const alerts = [1, 2, 3, 7, 8].map((i) => ({
    barIndex: i,
    time: i * 60_000,
    type: 'alertcondition' as const,
    title: 'Bullish',
    message: '',
  }));
  const shapes = [{ title: 'Buy', times: [10, 11, 12, 20].map((i) => i * 60_000) }];
  assert.equal(
    extractEvents(alerts, shapes).filter((e) => e.kind === 'entry').length,
    9,
    'every bar without edge',
  );
  const e = extractEvents(alerts, shapes, { edge: true }).filter((x) => x.kind === 'entry');
  assert.deepEqual(
    e.map((x) => [x.source, x.barTime / 60_000]),
    [
      ['alertcondition', 1],
      ['alertcondition', 7],
      ['shape', 10],
      ['shape', 20],
    ],
  );
});

test('decision 73: one contract across channels', () => {
  const ac = (title: string, time: number) => ({
    barIndex: 1,
    time,
    type: 'alertcondition' as const,
    title,
    message: title,
  });
  // a stop-hit or close condition is an exit for its side, never an entry
  assert.deepEqual(conditionExit('Long Stop Hit'), { side: 'long', exitType: 'sl' });
  assert.deepEqual(conditionExit('Short Stop-Out'), { side: 'short', exitType: 'sl' });
  assert.deepEqual(conditionExit('Exit Long'), { side: 'long', exitType: 'close' });
  assert.equal(conditionExit('Long Entry'), undefined);
  const ex = extractEvents([ac('Long Stop Hit', 10)], []);
  assert.deepEqual(
    ex.map((e) => [e.kind, e.side, e.exitType]),
    [['exit', 'long', 'sl']],
  );
  // a state or diagnostic word carries no direction
  assert.equal(directionalTitle('Upward Fine-Interval Bias'), undefined);
  assert.equal(directionalTitle('Bullish Regime'), undefined);
  assert.equal(directionalTitle('Bullish Internal OB Breakout'), 'long');
  // an informational alert() does not silence an independent condition on the same bar
  const info = A('🟡 PATTERN DETECTED | DELTA:BTCUSD | TF: 15 | Price: 100', 10);
  assert.deepEqual(
    extractEvents([info, ac('Bullish Internal OB Breakout', 10)], []).map((e) => [e.kind, e.source]),
    [
      ['info', 'alert'],
      ['entry', 'alertcondition'],
    ],
  );
  // an excluded or filtered alert() entry does not claim the bar either (the reviewer's residual case)
  assert.deepEqual(
    extractEvents(
      [
        A('🟢 LONG | DELTA:BTCUSD | TF: 15 | Price: 100 | SL: 90', 10),
        ac('Bullish Internal OB Breakout', 10),
      ],
      [],
      { sources: ['alertcondition'] },
    ).map((e) => [e.kind, e.source]),
    [['entry', 'alertcondition']],
  );
  assert.deepEqual(
    extractEvents(
      [
        A('🟢 LONG | DELTA:BTCUSD | TF: 15 | Price: 100 | SL: 90', 10),
        ac('Bullish Internal OB Breakout', 10),
      ],
      [],
      { labels: ['Bullish Internal'] },
    ).map((e) => [e.kind, e.source]),
    [['entry', 'alertcondition']],
  );
  // the allow-list decides before same-bar deduplication: the generic label never consumes the specific one
  const both = [ac('Bullish BOS', 10), ac('Higher Low MSS Sweep', 10)];
  assert.deepEqual(
    extractEvents(both, [], { labels: ['Higher Low MSS Sweep'] }).map((e) => [e.kind, e.label]),
    [['entry', 'Higher Low MSS Sweep']],
  );
});

test('decision 77: every dropped output is counted with its reason', () => {
  const ac = (title: string, time: number) => ({
    barIndex: 1,
    time,
    type: 'alertcondition' as const,
    title,
    message: title,
  });
  const drops: Record<string, number> = {};
  const evs = extractEvents(
    [
      A('🟢 LONG | DELTA:BTCUSD | TF: 15 | Price: 100 | SL: 90', 10),
      ac('Bullish Internal OB Breakout', 10),
      ac('Internal Bearish BOS', 20),
      ac('Equal Highs', 30),
    ],
    [{ title: 'plot', times: [40] } as any],
    { drops },
  );
  assert.deepEqual(
    evs.map((e) => [e.kind, e.source, e.barTime]),
    [['entry', 'alert', 10]],
  );
  assert.deepEqual(drops, {
    'condition: an alert() entry owned the bar': 1,
    'condition: context title (BOS, CHoCH, divergence…)': 1,
    'condition: no direction in title': 1,
    'shape: no direction in title': 1,
  });
});

test('decision 172: drawn labels are read as a last resort; glyphs, words, phrases and structure labels by their side', () => {
  const lab = (text: string, time: number, style?: string) => ({
    time,
    y: 100,
    text,
    style,
    createdAt: time,
  });
  const drawn = [
    lab('▲', 1000, 'label_up'),
    lab('▼', 2000, 'label_down'),
    lab('BUY', 3000),
    lab('S', 4000),
    lab('Bullish BOS', 5000),
    lab('CHoCH', 6000, 'label_down'),
    lab('1,234.5', 7000),
    lab('HIGH 100', 8000),
  ];
  const ev = extractEvents([], [], { drawn });
  assert.deepEqual(
    ev.map((e) => [e.side, e.barTime, e.source]),
    [
      ['long', 1000, 'label'],
      ['short', 2000, 'label'],
      ['long', 3000, 'label'],
      ['short', 4000, 'label'],
      ['long', 5000, 'label'],
      ['short', 6000, 'label'],
    ],
  );
  // not when another channel produced an entry
  const alert: any = { type: 'alertcondition', title: 'Buy Signal', message: '', time: 1000, barIndex: 1 };
  assert.equal(extractEvents([alert], [], { drawn }).filter((e) => e.source === 'label').length, 0);
  // never for a scanner on the reading-legacy list
  assert.equal(extractEvents([], [], { drawn, scannerId: 'kalman-step-signals' }).length, 0);
});

test('decision 172: an untitled or neutral shape takes its side from where it is drawn; pivots and extremes never do', () => {
  const sh = (title: string, extra: any, times: number[]) => ({ title, times, ...extra });
  const shapes = [
    sh('plot', { location: 'location.belowbar', shape: 'triangleup' }, [1000]),
    sh('Signal', { location: 'location.abovebar' }, [2000]),
    sh('Pivot High', { location: 'location.abovebar' }, [3000]),
    sh('Bubbles', { shape: 'arrowdown' }, [4000]),
    sh('Trail Mark', { location: 'absolute' }, [5000]),
  ];
  const ev = extractEvents([], shapes as any, {});
  assert.deepEqual(
    ev.map((e) => [e.side, e.barTime]),
    [
      ['long', 1000],
      ['short', 2000],
      ['short', 4000],
    ],
  );
  assert.equal(
    extractEvents([], shapes as any, { scannerId: 'kalman-step-signals' }).length,
    0,
    'legacy: titles only',
  );
});

test('decision 172: "above" and "below" carry direction in a condition title, except for a legacy scanner', () => {
  const a = (title: string, time: number): any => ({
    type: 'alertcondition',
    title,
    message: '',
    time,
    barIndex: time / 1000,
  });
  const alerts = [
    a('Price Crossed Above R1', 1000),
    a('Price Crossed Below S1', 2000),
    a('Price Crossed Above Pivot (P)', 3000),
  ];
  assert.deepEqual(
    extractEvents(alerts, [], {}).map((e) => e.side),
    ['long', 'short', 'long'],
  );
  assert.equal(extractEvents(alerts, [], { scannerId: 'kalman-step-signals' }).length, 0);
});

test('decision 172: a label drawn at a past bar is an entry on the bar it was created; one with no creation bar is not read', () => {
  const pivot = { time: 1000, y: 100, text: '▼', style: 'label_down', createdAt: 4000 };
  const ev = extractEvents([], [], { drawn: [pivot] });
  assert.deepEqual(
    ev.map((e) => [e.side, e.barTime]),
    [['short', 4000]],
  );
  assert.match(ev[0].message, /drawn at an earlier bar/);
  assert.equal(extractEvents([], [], { drawn: [{ time: 1000, y: 100, text: '▲' }] }).length, 0);
});

test('decision 186: with the bar length given, a shape two bars after the last is a new entry on a three-bar live tail too', () => {
  const B = 900_000;
  const shapes = [{ title: 'Buy', times: [10 * B, 12 * B] }] as any;
  const withBar = extractEvents([], shapes, { edge: true, barMs: B }).filter((e) => e.kind === 'entry');
  assert.equal(withBar.length, 2, 'two prints two bars apart are two entries');
  const legacy = extractEvents([], shapes, { edge: true }).filter((e) => e.kind === 'entry');
  assert.equal(
    legacy.length,
    1,
    'without the bar length the spacing is read off the prints (the old live reading)',
  );
  const run = extractEvents([], [{ title: 'Buy', times: [10 * B, 11 * B, 12 * B] }] as any, {
    edge: true,
    barMs: B,
  }).filter((e) => e.kind === 'entry');
  assert.equal(run.length, 1, 'a print on every bar is one state');
});
