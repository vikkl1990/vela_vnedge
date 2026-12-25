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

import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';
import { solanaSnapshot, deskRoutes } from '../isolation/deskRoutes.ts';
import { serveControls } from './solanaPaper.ts';
import { permissionFor } from '../auth/routes.ts';
import { once } from 'node:events';

const screened = (i: number) =>
  ['a', 'b'].map((wallet) => ({
    at: book(i).at,
    slot: i,
    pool: 'pool',
    mint: 'mint',
    wallet,
    signature: wallet,
    flow: 'buy' as const,
    sampleOwners: 12,
    creatorInSample: false,
    largestTenPct: 20,
  }));
test('Paper only starts forward, restores pending and fills once, exits while paused and persists evidence', (t) => {
  const dir = mkdtempSync('/tmp/spot-live-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'solana-paper-v1.db');
  const old = new DatabaseSync(path);
  old.exec('CREATE TABLE observations(slot INTEGER PRIMARY KEY,payload TEXT NOT NULL)');
  for (let i = 1; i <= 3; i++)
    old
      .prepare('INSERT INTO observations VALUES(?,?)')
      .run(i, JSON.stringify(event(i, [book(i)], screened(i - 1))));
  old.close();
  let now = book(3).at + 1;
  let s = journal(dir, () => now);
  assert(s.lab.candidate.held);
  assert.equal(s.paper.cash, terms.cash);
  assert.equal(s.paper.receipts.length, 0);
  s.append(event(4));
  assert(s.paper.pending);
  s.close();
  s = journal(dir, () => now);
  s.append(event(5));
  assert.equal(s.paper.held?.fill.slot, 5);
  assert.equal(s.paper.signals[0].fillSlot, 5);
  assert.equal(s.paper.signals[0].slot, 4);
  now = book(5).at + 10;
  assert(!s.control('close', '4'));
  assert(s.control('pause', ''));
  const snapshot = {
    ...s.lab.view(),
    mode: 'paper' as const,
    paper: s.paper.snapshot(s.lab.rows),
    newPools: null,
  };
  assert(solanaSnapshot(snapshot, now).paper?.paused);
  assert.throws(() => solanaSnapshot({ ...snapshot, mode: 'research' }, now));
  assert.throws(() => solanaSnapshot({ ...snapshot, paper: { ...snapshot.paper, start: now } }, now));
  s.close();
  s = journal(dir, () => now);
  assert(s.paper.paused);
  s.append(event(6, [book(6, 1650000)]));
  assert.equal(s.paper.pending?.reason, 'Stop');
  s.append(event(7, []));
  assert.equal(s.paper.closed, 0);
  s.append(event(8, [book(8, 1650000)]));
  s.append(event(9));
  assert.equal(s.paper.closed, 1);
  assert(!s.paper.pending);
  assert(s.paper.net < 0);
  assert.equal(s.paper.cash, terms.cash + s.paper.net);
  assert.throws(() => s.append(event(9)));
  // The shared book gets the closed round trip in USDC, with the account's own net.
  const check = (h: ReturnType<typeof s.history>) => {
    assert.equal(h.trades.length, 1);
    const [trade] = h.trades;
    assert.equal(trade.net, s.paper.net / 1e6);
    assert.equal(trade.fees, (2 * terms.network) / 1e6);
    assert.equal(trade.id, '5');
    assert.equal(trade.reason, 'Stop');
    assert.ok(trade.r! < 0 && trade.entryAt < trade.exitAt);
    assert.deepEqual(
      h.days.map((d) => [d.closed, d.wins, d.net]),
      [[1, 0, trade.net]],
    );
  };
  check(s.history(now));
  s.close();
  s = journal(dir, () => now);
  check(s.history(now));
  s.close();
  const db = new DatabaseSync(path, { readOnly: true });
  const records = db
    .prepare('SELECT evidence FROM paper_receipts ORDER BY slot')
    .all()
    .map((r) => JSON.parse(String(r.evidence)));
  assert.deepEqual(
    records.map((r) => r.receipt.slot),
    [5, 8],
  );
  assert(
    records.every(
      (r) => r.fill.hash === r.receipt.hash && r.fill.requested >= r.order.row.at + terms.latency,
    ),
  );
  db.close();
});
test('Paper blocks lost safety evidence, cancels pending entries and uses later slots for a partial manual close', (t) => {
  const dir = mkdtempSync('/tmp/spot-safety-');
  let now = book(0).at;
  const s = journal(dir, () => now);
  t.after(() => {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  s.append(event(1));
  s.append(event(2, [book(2)], screened(1)));
  s.append(event(3, [{ ...book(3), lpBurn: 0 }]));
  assert.equal(s.paper.blocked, 1);
  assert.equal(s.paper.signals[0].outcome, 'Blocked at fill · LP burn unconfirmed');
  assert.equal(s.paper.receipts.length, 0);
  s.append(event(4));
  now = book(4).at + 1;
  assert(s.control('pause', ''));
  assert.equal(s.paper.cancelled, 1);
  assert.equal(s.paper.signals[0].outcome, 'Cancelled on pause');
  s.append(event(5));
  now = book(5).at + 1;
  assert(s.control('resume', ''));
  s.append(event(6));
  s.append(event(7));
  now = book(7).at + 1;
  assert(s.control('close', '7'));
  assert(!s.control('close', '7'));
  for (const i of [8, 9]) s.append(event(i, [{ ...book(i), units: '300000000' }]));
  assert.deepEqual(
    s.paper.receipts.map((r) => r.reason),
    ['Reserve inflow', 'Manual exit', 'Manual exit'],
  );
  assert.equal(s.paper.receipts[1].net, null);
  assert.equal(s.paper.closed, 1);
  assert.equal(s.paper.cash, terms.cash + s.paper.net);
});
test('Solana API checks trade role, Paper scope, matching entry and fresh view before the local socket', async (t) => {
  const dir = mkdtempSync('/tmp/spot-cmd-');
  const before = process.env.VNEDGE_SOLANA_VIEW;
  const path = (process.env.VNEDGE_SOLANA_VIEW = join(dir, 'solana.json'));
  const s = journal(dir);
  const server = serveControls(dir, s.control);
  t.after(() => {
    server.close();
    s.close();
    rmSync(dir, { recursive: true, force: true });
    if (before === undefined) delete process.env.VNEDGE_SOLANA_VIEW;
    else process.env.VNEDGE_SOLANA_VIEW = before;
  });
  await once(server, 'listening');
  const now = Date.now();
  s.append({ batch: { ...event(1, []).batch, at: now }, details: [] });
  const publish = (over: object) =>
    writeFileSync(
      path,
      JSON.stringify({
        ...s.lab.view(),
        mode: 'paper',
        paper: s.paper.snapshot([]),
        newPools: null,
        ...over,
      }),
    );
  const base = '/api/paper/desks/solana/control';
  const routes = new Map<string, Function>();
  const cfg = {
    runtimeProfile: 'eth-scalping',
    execution: { mode: 'paper', allowProduction: false },
    ethScannerPaper: { independentSides: true },
    symbols: ['ETHUSD'],
  };
  deskRoutes(
    (_, path, fn) => {
      routes.set(path, fn);
    },
    { db: { readOnly: true }, ethScalpingOnly: true, config: { get: () => cfg } } as never,
  );
  const run = (action: string, id?: string) => routes.get(base)!({}, null, { action, id });
  assert.equal(permissionFor('POST', base), 'trade');
  publish({});
  assert.throws(() => run('buy'));
  assert.throws(() => run('close', '1'));
  await run('pause');
  assert(s.paper.paused);
  await run('resume');
  assert(!s.paper.paused);
  for (const bad of [{ mode: 'research' }, { at: now - 47000 }, { desk: 'eth' }]) {
    publish(bad);
    assert.throws(() => run('pause'));
  }
  publish({});
  cfg.execution.mode = 'live';
  assert.throws(() => run('pause'));
});

test('Paper keeps the rejection when a pool rotates out, with no receipts from prior research', (t) => {
  const dir = mkdtempSync('/tmp/spot-history-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let s = journal(dir, () => book(0).at);
  for (let i = 1; i <= 55; i++) s.append(event(i));
  s.append(event(56, []));
  s.close();
  s = journal(dir, () => book(57).at);
  assert.equal(s.paper.signals.length, 48);
  assert.equal(s.paper.signals[0].slot, 55);
  assert.equal(s.paper.signals[0].outcome, 'Holders unknown');
  assert.equal(s.paper.cash, terms.cash);
  assert.equal(s.paper.receipts.length, 0);
  s.close();
});
test('Paper queues targets and timed exits, requires a later observation and survives a failed commit', (t) => {
  for (const target of [true, false]) {
    const dir = mkdtempSync('/tmp/spot-rollback-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    let s = journal(dir, () => book(0).at);
    s.append(event(1));
    s.append(event(2, [book(2)], screened(1)));
    const db = new DatabaseSync(join(dir, 'solana-paper-v1.db'));
    db.exec(
      "CREATE TRIGGER fail_receipt BEFORE INSERT ON paper_receipts BEGIN SELECT RAISE(ABORT,'test error'); END",
    );
    assert.throws(() => s.append(event(3)), /test error/);
    s.close();
    db.exec('DROP TRIGGER fail_receipt');
    db.close();
    s = journal(dir, () => book(3).at);
    assert.equal(s.lab.slot, 2);
    assert.equal(s.paper.signals[0].outcome, 'Pending buy');
    assert.equal(s.paper.cash, terms.cash);
    s.append(event(3));
    const i = target ? 4 : 44;
    const usd = target ? 2300000 : 2000000;
    s.append(event(i, [book(i, usd)]));
    assert.equal(s.paper.pending?.reason, target ? 'Target' : 'Time exit');
    assert.equal(s.paper.closed, 0);
    s.append(event(i + 1, [book(i + 1, usd)]));
    assert.equal(s.paper.closed, 1);
    assert.equal(s.paper.receipts.length, 2);
    assert.equal(s.paper.wins, Number(target));
    assert.equal(s.paper.cash, terms.cash + s.paper.net);
    s.close();
  }
});
