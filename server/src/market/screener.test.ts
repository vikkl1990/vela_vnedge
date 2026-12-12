import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveTape } from './liveTape.ts';
import { screenerRows } from './screener.ts';

const NOW = Date.UTC(2026, 11, 12, 17, 0, 0);

test('a row joins the market list, the movers ring and the last five minutes of tape', () => {
  const tape = new LiveTape();
  tape.onTrade({ symbol: 'BTCUSD', price: 50_000, qty: 100, timeMs: NOW - 10_000, aggressor: 'buy' }, NOW);
  tape.onTrade({ symbol: 'BTCUSD', price: 50_100, qty: 40, timeMs: NOW - 200_000, aggressor: 'sell' }, NOW);
  const rows = screenerRows(
    [{ symbol: 'BTCUSD', price: 50_050, change24hPct: 2.5, volume24h: 9e8, contractValue: 0.001 },
      { symbol: 'NEWUSD', price: 1.2, change24hPct: -4, volume24h: 3e5, contractValue: 1 },
      { symbol: 'DEADUSD', price: 0, change24hPct: 0, volume24h: 0, contractValue: 1 }],
    [{ symbol: 'BTCUSD', price: 50_050, ch5: 0.4, ch15: -0.2, ch60: null, peak: 0.4 }],
    new Set(['BTCUSD']), s => tape.view(s, NOW));
  assert.deepEqual(rows.map(r => r.symbol), ['BTCUSD', 'NEWUSD'], 'a market without a price is left out');
  const [btc, other] = rows;
  assert.deepEqual([btc.ch5, btc.ch15, btc.ch60], [0.4, -0.2, null]);
  assert.equal(btc.turnover24h, 9e8); assert.equal(btc.tracked, true);
  assert.equal(btc.tape5m!.buy, 50_000 * 100 * 0.001, 'contracts become USD through the contract value');
  assert.equal(btc.tape5m!.sell, 50_100 * 40 * 0.001);
  assert.equal(btc.tape5m!.trades, 2);
  assert.ok(Math.abs(btc.tape5m!.rangePct! - 0.2) < 1e-9);
  assert.deepEqual([other.ch5, other.tracked, other.tape5m], [null, false, null], 'no tape for a market the bot does not follow');
});

test('a followed market with no prints shows an empty tape, not a missing one', () => {
  const tape = new LiveTape();
  const [r] = screenerRows([{ symbol: 'ETHUSD', price: 1500, change24hPct: 0, volume24h: 1e6, contractValue: 0.01 }], [], new Set(['ETHUSD']), s => tape.view(s, NOW));
  assert.deepEqual(r.tape5m, { buy: 0, sell: 0, trades: 0, rangePct: null });
});
