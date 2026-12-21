import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { swap, screen, terms, SpotLab } from './solanaLab.ts';
import { journal } from './solanaService.ts';
import { decode, PROGRAM, key, type Observation, type Diligence } from './solanaFeed.ts';
function book(i: number, usd = 2000000 + i * 20): Observation {
  const at = 1800000000000 + i * 4500;
  return {
    id: 'pool',
    mint: 'mint',
    creator: 'dev',
    quoteVault: 'usd',
    assetVault: 'coin',
    usd: String(usd * 1e6),
    units: String(1000000000000 - i * 1000000),
    supply: '2000000000000',
    decimals: 6,
    fee: 2500,
    name: 'Test',
    slot: i,
    at,
    requested: at - 100,
    lpBurn: 99,
    opened: 123,
    hash: 'a'.repeat(64),
    reason: null,
  };
}
function event(n: number, rows = [book(n)], details: Diligence[] = []) {
  return { batch: { at: book(n).at, slot: n, rows, discovered: rows.length, excluded: [] }, details };
}
test('integer swaps round fees up and output down without exceeding reserves', () => {
  const q = swap(1000n, 3000n, 100n, 2500);
  assert.deepEqual(q, { fee: 1n, out: 270n });
  assert.equal(swap(100n, 200n, 1n, 2500).out, 0n);
  assert.throws(() => swap(0n, 2n, 3n, 0));
  assert.equal(key(Buffer.alloc(32), 0), '1'.repeat(32));
  assert.throws(
    () =>
      decode(
        { id: 'x', name: 'X' },
        {} as never,
        new Map([
          [
            'x',
            { owner: PROGRAM, executable: false, data: [Buffer.alloc(637).toString('base64'), 'base64'] },
          ],
        ]),
        1,
        1,
        1,
      ),
    /layout/,
  );
});
test('two slots, request latency, actual liquidity, one ticket and net accounting', () => {
  const lab = new SpotLab();
  lab.apply(event(1));
  lab.apply(event(2));
  assert(lab.baseline.pending);
  assert(!lab.candidate.pending);
  assert.throws(() => lab.apply(event(2)));
  lab.apply(event(3, [{ ...book(3), requested: book(2).at + 1 }]));
  assert(!lab.baseline.held);
  lab.apply(event(4));
  const state = lab.view().baseline;
  assert.equal(state.receipts[0].slot, 4);
  assert.equal(state.receipts[0].sourceSlot, 2);
  assert.equal(state.cash, terms.cash - terms.ticket - terms.network);
  lab.apply(event(5, [book(5, 1700000)]));
  assert.equal(lab.view().baseline.pending, 'Stop');
  lab.apply(event(6, []));
  assert(lab.view().baseline.unpriced);
  assert.equal(lab.view().baseline.closed, 0);
  lab.apply(event(7, [book(7, 1700000)]));
  const done = lab.view().baseline;
  assert.equal(done.closed, 1);
  assert.equal(done.cash, terms.cash + done.net);
  assert.equal(done.net, done.receipts[0].usdc - terms.ticket - 2 * terms.network);
  assert(done.net < 0);
});
test('unknown owners, duplicate wallets and future observations cannot establish independent demand', () => {
  const r = book(4),
    p = book(3);
  const d: Diligence = {
    at: p.at,
    slot: 3,
    pool: r.id,
    mint: r.mint,
    signature: 'a',
    flow: 'buy',
    wallet: 'one',
    sampleOwners: 15,
    creatorInSample: false,
    largestTenPct: 15,
  };
  assert.equal(screen(r, p, [], r.at).gate, 'Holders unknown');
  for (const item of [
    { ...d, signature: 'b' },
    { ...d, wallet: 'two', at: r.at + 50 },
    { ...d, wallet: 'two', slot: 8 },
    { ...d, wallet: 'two', pool: 'another' },
  ]) {
    assert.equal(screen(r, p, [d, item], r.at).gate, 'Buyer diversity unconfirmed');
  }
  const items = [d, { ...d, wallet: 'two', signature: 'b' }];
  assert.equal(screen(r, p, items, r.at).gate, 'Candidate');
  assert.equal(screen({ ...r, lpBurn: 0 }, p, items, r.at).gate, 'LP burn unconfirmed');
  assert.equal(screen({ ...r, reason: 'Freeze authority' }, p, items, r.at).gate, 'Freeze authority');
});
test('recovery restores pending reservations and open exposure without double spend', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spot-test-'));
  try {
    let store = journal(dir);
    store.append(event(1));
    store.append(event(2));
    store.close();
    store = journal(dir);
    store.append(event(3));
    const before = store.lab.view();
    store.close();
    store = journal(dir);
    assert.deepEqual(store.lab.view(), before);
    assert.throws(() => store.append(event(3)));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('missing market cannot turn an expired signal into an entry', () => {
  const lab = new SpotLab();
  lab.apply(event(1));
  lab.apply(event(2));
  lab.apply(event(20));
  assert.equal(lab.baseline.stale, 1);
  assert.equal(lab.view().baseline.cash, terms.cash);
  assert.equal(lab.view().baseline.receipts.length, 0);
});

test('the two simulations cannot borrow from each other or backdate partial sales', () => {
  const lab = new SpotLab();
  const rivals = (n: number) => [book(n), { ...book(n, 2000000 + 50 * n), id: 'pool2', mint: 'mint2' }];
  lab.apply(event(1, rivals(1)));
  lab.apply(event(2, rivals(2)));
  lab.apply(event(3, rivals(3)));
  assert.equal(lab.baseline.held?.id, 'pool2');
  assert.equal(lab.candidate.cash, terms.cash);
  assert.equal(lab.baseline.cash, terms.cash - terms.ticket - terms.network);
  const reduced = (n: number) => [{ ...rivals(n)[1], units: '300000000' }];
  lab.apply(event(4, reduced(4)));
  lab.apply(event(5, reduced(5)));
  assert.equal(lab.baseline.closed, 0);
  assert.equal(lab.baseline.receipts.at(-1)?.net, null);
  assert.equal(lab.baseline.receipts.at(-1)?.qty, '3000000');
  lab.apply(event(6, reduced(6)));
  assert.equal(lab.view().baseline.closed, 1);
  assert.equal(lab.baseline.cash, terms.cash + lab.baseline.net);
  assert.equal(lab.baseline.receipts.at(-1)?.sourceSlot, 5);
  assert.equal(lab.candidate.cash, terms.cash);
});
test('unknown creator or LP observations cannot pass a holder check', () => {
  const a = {
    at: book(2).at,
    slot: 2,
    pool: 'pool',
    mint: 'mint',
    signature: 'a',
    flow: 'buy' as const,
    wallet: 'one',
    sampleOwners: 13,
    creatorInSample: null,
    largestTenPct: 1,
  };
  const b = { ...a, signature: 'b', wallet: 'two' };
  assert.equal(screen(book(3), book(2), [a, b], book(3).at).gate, 'Holders unknown');
});
