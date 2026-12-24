import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  holderIndex,
  holders,
  inspect,
  key,
  lpEvidence,
  PROGRAM,
  TOKEN,
  USDC,
  type Observation,
  type Diligence,
} from './solanaFeed.ts';
import { rankUniverse, Reviews, watchPools } from './solanaDiscovery.ts';
import { screen, terms } from './solanaLab.ts';
import { SolanaPaper } from './solanaPaper.ts';

const addr = (n: number) => key(Buffer.alloc(32, n), 0);
function observation(slot = 100, at = Date.now()): Observation {
  return {
    slot,
    id: addr(1),
    creator: addr(2),
    assetVault: addr(3),
    quoteVault: addr(4),
    mint: addr(5),
    name: 'Asset',
    at,
    requested: at - 100,
    opened: 1,
    decimals: 6,
    fee: 2500,
    units: String(2000000000 - slot * 5000),
    usd: String(3000000000 + slot * 2000000),
    supply: '10000000000',
    reason: null,
    hash: 'a'.repeat(64),
    ...lpEvidence(addr(6), 10100n, 1000n),
  };
}
const index = (length = 100) => ({
  context: { slot: 101 },
  value: Array.from({ length }, (_, i) => ({
    address: addr(i === 0 ? 3 : 10 + i),
    amount: i === 0 ? '1999500000' : '100000000',
    decimals: 6,
  })),
});
test('LP removal uses integer supply, excludes the 100 unissued atoms and never rounds up at 90%', () => {
  const raw = lpEvidence(addr(6), 387298334620n, 387298334520n);
  assert.equal(raw.lpBurn, 0);
  assert.equal(raw.lp.issued, raw.lp.remaining);
  assert.equal(lpEvidence(addr(6), 10100n, 1001n).lpBurn, 89.99);
  assert.equal(lpEvidence(addr(6), 10100n, 1000n).lpBurn, 90);
  assert.equal(lpEvidence(addr(6), 10100n, 0n).lpBurn, 100);
  assert.equal(lpEvidence(addr(6), 100n, 0n).lpBurn, 0);
  assert.throws(() => lpEvidence(addr(6), 100n, 1n));
  assert.throws(() => lpEvidence(addr(6), 99n, 0n));
  const row = observation();
  assert.equal(screen({ ...row, ...raw }, undefined, [], row.at).gate, 'LP burn below 90%');
});
test('index accepts an ordered extended response while retaining the 20-account sample, rejects stale or ambiguous data', () => {
  const r = observation();
  assert.deepEqual(
    holderIndex(r, index()),
    index(20).value.map((x) => x.address),
  );
  for (const slot of [0, 99, 181, NaN])
    assert.throws(() => holderIndex(r, { ...index(), context: { slot } }));
  for (const patch of [
    { address: addr(11) },
    { amount: '9000000000' },
    { amount: '1.0' },
    { decimals: 8 },
    { address: '' },
  ]) {
    const h = index();
    Object.assign(h.value[6], patch);
    assert.throws(() => holderIndex(r, h));
  }
  assert.throws(() => holderIndex(r, index(101)));
  assert.throws(() => holderIndex({ ...r, assetVault: addr(88) }, index()));
});
function bytes(k: string) {
  let n = 0n;
  for (const c of k)
    n = n * 58n + BigInt('123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'.indexOf(c));
  return Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
}
const account = (b: Buffer, owner = TOKEN) => ({
  owner,
  executable: false,
  data: [b.toString('base64'), 'base64'],
});
function snapshot() {
  const pool = Buffer.alloc(637);
  createHash('sha256').update('account:PoolState').digest().copy(pool, 0, 0, 8);
  for (const [offset, v] of [
    [40, 2],
    [72, 3],
    [104, 4],
    [136, 6],
    [168, 5],
  ] as const)
    Buffer.alloc(32, v).copy(pool, offset);
  bytes(USDC).copy(pool, 200);
  const mint = Buffer.alloc(82);
  mint[44] = 6;
  mint[45] = 1;
  mint.writeBigUInt64LE(10000000000n, 36);
  const accounts = Array.from({ length: 20 }, (_, i) => {
    const token = Buffer.alloc(165);
    Buffer.alloc(32, 5).copy(token);
    Buffer.alloc(32, i === 0 ? 2 : i === 2 ? 51 : 50 + i).copy(token, 32);
    token[108] = 1;
    token.writeBigUInt64LE(i === 0 ? 1999500000n : 100000000n, 64);
    return account(token);
  });
  return { context: { slot: 102 }, value: [...accounts, account(mint), account(pool, PROGRAM)] };
}
test('holder addresses are verified at a later confirmed slot, deduplicated by owner, excluding the vault and preserving the evidence lifetime', async (t) => {
  const row = observation();
  let snap = snapshot(),
    limited = false;
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body));
    calls.push(req.method);
    assert.equal(req.params[1].commitment, 'confirmed');
    if (req.method === 'getTokenLargestAccounts') {
      assert.equal(url, 'https://moltnode.ag/solana');
      assert.equal(req.params[0], row.mint);
      return limited ? new Response('', { status: 429 }) : Response.json({ id: 1, result: index() });
    }
    assert.equal(url, 'https://api.mainnet-beta.solana.com');
    if (req.method === 'getSignaturesForAddress') return Response.json({ id: 1, result: [] });
    assert.equal(req.method, 'getMultipleAccounts');
    assert.equal(req.params[1].minContextSlot, 101);
    assert.deepEqual(req.params[0], [...index(20).value.map((x) => x.address), row.mint, row.id]);
    return Response.json({ id: 1, result: snap });
  });
  const h = await holders(row);
  assert.equal(h.sampleOwners, 18);
  assert.equal(h.largestTenPct, 11);
  assert.equal(h.creatorInSample, false);
  assert.deepEqual(calls, ['getTokenLargestAccounts', 'getMultipleAccounts']);
  const proof = h.holderProof;
  const evidence: Diligence[] = ['one', 'two'].map((wallet, i) => ({
    ...h,
    at: proof.at + 1,
    pool: row.id,
    mint: row.mint,
    wallet,
    signature: 's' + i,
    flow: 'buy',
  }));
  const next = observation(104, proof.at + 5000);
  const read = (r: Observation) => screen(r, row, evidence, r.at);
  assert.equal(read(next).gate, 'Candidate');
  for (const bad of [
    { supply: '4' },
    { creator: 'bad' },
    { assetVault: 'bad' },
    { id: 'other' },
    { at: proof.at + 180000 },
  ]) {
    assert.equal(read({ ...next, ...bad }).gate, 'Holders unknown');
  }
  const noProof = evidence.map((x) => ({ ...x, holderProof: undefined }));
  assert.equal(screen(next, row, noProof, next.at).gate, 'Holders unknown');
  const exec = new SolanaPaper(row.requested);
  exec.apply([read(next)], next.at);
  assert(exec.pending);
  const later = observation(107, proof.at + 9500);
  const received = exec.apply([screen(later, next, evidence, later.at)], later.at);
  assert.equal(received?.receipt.side, 'buy');
  assert.equal(received?.fill.check?.holderProof?.hash, proof.hash);
  assert.equal(exec.cash, terms.cash - terms.ticket - terms.network);
  snap = snapshot();
  snap.context.slot = 100;
  await assert.rejects(() => holders(row));
  snap = snapshot();
  snap.value[4].owner = PROGRAM;
  await assert.rejects(() => holders(row));
  snap = snapshot();
  snap.value[5] = account(Buffer.alloc(165));
  await assert.rejects(() => holders(row));
  limited = true;
  const failed = await inspect(row, true);
  assert.equal(failed.sampleOwners, null);
  assert.match(failed.holderError!, /429/);
});
test('discovery uses on-chain data only for scheduling, always watches held pools and bounds index requests', () => {
  const rows = Array.from({ length: 28 }, (_, i) => ({
    ...observation(),
    id: addr(80 + i),
    name: String(i),
    volume: 100 - i,
    burnPercent: 100,
  }));
  const checked = rows.map((r, i) =>
    i < 10 ? { ...r, lpBurn: 0 } : i === 10 ? { ...r, reason: 'Low USDC reserve' } : r,
  );
  const u = rankUniverse([rows.slice(0, 10), rows], checked);
  assert.equal(u.list.length, 28);
  assert.equal(u.priority.length, 17);
  const pinned = { id: 'held', name: 'Held' };
  const a = watchPools(u, [pinned], 0),
    b = watchPools(u, [pinned], 1);
  assert.equal(a[0].id, pinned.id);
  assert.equal(a.length, 12);
  assert.equal(new Set(a.map((p) => p.id)).size, 12);
  assert(a.some((x) => x.id === rows[11].id));
  assert(!a.some((x) => 'volume' in x || 'lpBurn' in x));
  assert.notDeepEqual(a, b);
  const reviews = new Reviews();
  const batch = checked.map((x) => screen(x, undefined, [], x.at));
  const first = reviews.choose(batch, u.priority, 100000);
  assert.equal(first.holder?.id, rows[11].id);
  assert(!reviews.choose(batch, u.priority, 149999).holder);
  assert.equal(reviews.choose(batch, u.priority, 150000).holder?.id, rows[12].id);
  assert.equal(reviews.choose(batch, u.priority, 200000).holder?.id, rows[13].id);
  assert.equal(reviews.choose([], [], 250000).focus, undefined);
});

test('rotating pools receive checks even when the three leaders never leave the live view', () => {
  const rs = Array.from({ length: 22 }, (_, i) => ({
    ...observation(),
    id: addr(i + 35),
    name: String(i),
    volume: 100 - i,
  }));
  const universe = rankUniverse([rs], rs);
  const inspect = new Reviews();
  const visited = new Set<string>();
  const focus = new Set<string>();
  let prior = -Infinity;
  for (let i = 0; i < 12 * 30; i++) {
    const live = new Set(
      watchPools(universe, [{ id: 'other', name: 'held' }], Math.floor(i / 12)).map((r) => r.id),
    );
    const rows = rs
      .filter((x) => live.has(x.id))
      .map((x, n) => ({ ...screen(x, undefined, [], x.at), buyers: n === 0 ? 1 : 0 }));
    const now = i * 9300;
    const visit = inspect.choose(rows, universe.priority, now);
    if (visit.holder) {
      assert(now - prior >= 50000);
      prior = now;
      visited.add(visit.holder.id);
    }
    if (visit.focus) focus.add(visit.focus.id);
  }
  assert.equal(focus.size, 22);
  assert.equal(visited.size, 22);
});
