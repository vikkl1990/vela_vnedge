import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SymbolMap } from './symbolMap.ts';

test('symbol index preserves Map insertion order across replacement, reversal and rollback', () => {
  const indexed = new SymbolMap<{ symbol: string; qty: number }>();
  const plain = new Map<number, { symbol: string; qty: number }>();
  const verify = () => {
    assert.deepEqual([...indexed], [...plain]);
    for (const symbol of ['SOLUSD', 'ETHUSD', 'INITUSD'])
      assert.deepEqual(
        indexed.forSymbol(symbol),
        [...plain.values()].filter((p) => p.symbol === symbol),
      );
  };
  for (let i = 0; i < 6000; i++) {
    const v = { symbol: ['SOLUSD', 'ETHUSD', 'INITUSD'][i % 3], qty: i };
    indexed.set(i, v);
    plain.set(i, v);
  }
  verify();
  for (const [id, symbol] of [
    [0, 'SOLUSD'],
    [1, 'INITUSD'],
    [6001, 'SOLUSD'],
  ] as const) {
    indexed.set(id, { symbol, qty: 10 });
    plain.set(id, { symbol, qty: 10 });
    verify();
  }
  indexed.delete(10);
  plain.delete(10);
  verify();
  const snapshot = [...plain];
  indexed.clear();
  plain.clear();
  verify();
  for (const [id, value] of snapshot) {
    indexed.set(id, value);
    plain.set(id, value);
  }
  verify();
  const copy = indexed.forSymbol('SOLUSD');
  copy.length = 0;
  verify();
});
