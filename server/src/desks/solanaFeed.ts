// Public reads only. No wallet, signing material, transaction creation or submission.
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

export const PROGRAM = 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C';
export const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function key(b: Buffer, offset: number) {
  const bits = b.subarray(offset, offset + 32);
  assert.equal(bits.length, 32);
  let n = BigInt('0x' + bits.toString('hex')),
    s = '';
  while (n) {
    s = alphabet[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const byte of bits) {
    if (byte) break;
    s = '1' + s;
  }
  return s;
}
const valid = (id: string) => typeof id === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(id);
type Account = { owner: string; executable: boolean; data: [string, string] };
export type Pool = { id: string; name: string };
type Address = {
  id: string;
  config: string;
  creator: string;
  vault0: string;
  vault1: string;
  lp: string;
  mint0: string;
  mint1: string;
};
export type Observation = {
  slot: number;
  at: number;
  requested: number;
  id: string;
  name: string;
  mint: string;
  creator: string;
  quoteVault: string;
  assetVault: string;
  usd: string;
  units: string;
  supply: string;
  decimals: number;
  fee: number;
  lpBurn: number;
  opened: number;
  hash: string;
  reason: string | null;
};
export type Batch = {
  at: number;
  slot: number;
  rows: Observation[];
  excluded: { id: string; name: string; reason: string }[];
  discovered: number;
};
function binary(a: Account | null, owner: string, size: number, layout?: string) {
  assert(a && a.owner === owner && !a.executable && a.data[1] === 'base64', 'Account owner or encoding');
  const b = Buffer.from(a.data[0], 'base64');
  assert.equal(b.length, size, 'Unsupported account size');
  if (layout)
    assert(
      b.subarray(0, 8).equals(
        createHash('sha256')
          .update('account:' + layout)
          .digest()
          .subarray(0, 8),
      ),
      'Wrong program layout',
    );
  return b;
}
function addresses(id: string, b: Buffer): Address {
  return {
    id,
    config: key(b, 8),
    creator: key(b, 40),
    vault0: key(b, 72),
    vault1: key(b, 104),
    lp: key(b, 136),
    mint0: key(b, 168),
    mint1: key(b, 200),
  };
}
function mint(a: Account | null, d: number) {
  const b = binary(a, TOKEN, 82);
  assert(b[45] === 1 && b[44] === d && d <= 12, 'Mint state');
  return {
    supply: b.readBigUInt64LE(36),
    authority: b.readUInt32LE(0) !== 0,
    freeze: b.readUInt32LE(46) !== 0,
  };
}
export function decode(
  pool: Pool,
  refs: Address,
  accounts: Map<string, Account | null>,
  slot: number,
  requested: number,
  at: number,
): Observation {
  const get = (id: string) => accounts.get(id) ?? null;
  const b = binary(get(pool.id), PROGRAM, 637, 'PoolState');
  assert.deepEqual(addresses(pool.id, b), refs, 'Pool keys changed');
  assert(key(b, 232) === TOKEN && key(b, 264) === TOKEN, 'Unsupported token extensions');
  const q = refs.mint0 === USDC ? 0 : 1;
  assert(
    [refs.mint0, refs.mint1][q] === USDC && refs.mint0 !== refs.mint1 && b[331 + q] === 6,
    'Wrong quote asset',
  );
  const asset = q === 0 ? refs.mint1 : refs.mint0;
  const cfg = binary(get(refs.config), PROGRAM, 236, 'AmmConfig');
  const fee = Number(cfg.readBigUInt64LE(12));
  assert(fee >= 0 && fee < 1_000_000 && b[390] === 0, 'Unsupported fee schedule');
  const opened = Number(b.readBigUInt64LE(373)) * 1000;
  assert(!(b[329] & 4) && opened <= at, 'Swap disabled or not open');
  const balances = [refs.vault0, refs.vault1].map((v, i) => {
    const a = binary(get(v), TOKEN, 165);
    assert(
      a[108] === 1 && key(a, 0) === [refs.mint0, refs.mint1][i] && a.readUInt32LE(72) === 0,
      'Invalid token vault',
    );
    const amount =
      a.readBigUInt64LE(64) -
      b.readBigUInt64LE(341 + i * 8) -
      b.readBigUInt64LE(357 + i * 8) -
      b.readBigUInt64LE(397 + i * 8);
    assert(amount > 0n, 'Empty reserves');
    return amount;
  });
  assert(
    key(binary(get(refs.vault0), TOKEN, 165), 32) === key(binary(get(refs.vault1), TOKEN, 165), 32),
    'Vault authority mismatch',
  );
  const decimals = b[332 - q],
    token = mint(get(asset), decimals);
  const lp = mint(get(refs.lp), b[330]),
    issued = b.readBigUInt64LE(333);
  assert(issued >= lp.supply && issued > 0n && token.supply >= balances[1 - q], 'Invalid supply');
  const lpBurn = Number(((issued - lp.supply) * 10000n) / issued) / 100;
  const usd = balances[q],
    units = balances[1 - q];
  const hash = createHash('sha256')
    .update(JSON.stringify([slot, ...Object.values(refs).map((k) => get(k)?.data[0])]))
    .digest('hex');
  const reason = token.freeze
    ? 'Freeze authority'
    : token.authority
      ? 'Mint authority'
      : usd < 1000000000n
        ? 'Low USDC reserve'
        : null;
  return {
    ...pool,
    requested,
    at,
    slot,
    mint: asset,
    creator: refs.creator,
    quoteVault: q === 0 ? refs.vault0 : refs.vault1,
    assetVault: q === 0 ? refs.vault1 : refs.vault0,
    usd: String(usd),
    units: String(units),
    supply: String(token.supply),
    decimals,
    fee,
    lpBurn,
    opened,
    hash,
    reason,
  };
}
async function getJSON(url: string, body?: unknown) {
  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(6000),
    ...(body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : {}),
  });
  if (!response.ok) throw Error('Feed HTTP ' + response.status);
  return response.json() as Promise<any>;
}
async function rpc(
  method:
    | 'getMultipleAccounts'
    | 'getTokenLargestAccounts'
    | 'getSignaturesForAddress'
    | 'getTransaction'
    | 'getBlockTime',
  params: unknown[],
) {
  const read = () =>
    getJSON('https://api.mainnet-beta.solana.com', { jsonrpc: '2.0', id: 1, method, params });
  let out = await read();
  // The public RPC can send consecutive reads to differently synced nodes.
  // Retry the exact slot constraints. Never downgrade commitment or retry rate limits.
  for (const ms of [600, 1400]) {
    if (![-32016, -32004].includes(out.error?.code)) break;
    await new Promise((resolve) => setTimeout(resolve, ms));
    out = await read();
  }
  if (out.error || out.id !== 1 || out.result == null)
    throw Error(method + ' unavailable ' + (out.error?.code ?? ''));
  return out.result;
}
async function multi(ids: string[], minContextSlot: number) {
  assert(ids.length > 0 && ids.length <= 100 && ids.every(valid));
  const result = await rpc('getMultipleAccounts', [
    ids,
    { commitment: 'confirmed', encoding: 'base64', minContextSlot },
  ]);
  const slot = result.context.slot;
  assert(Number.isSafeInteger(slot) && slot >= minContextSlot && ids.length === result.value.length);
  return { slot, accounts: new Map<string, Account | null>(ids.map((id, i) => [id, result.value[i]])) };
}
export async function discover() {
  const r = await getJSON(
    'https://api-v3.raydium.io/pools/info/mint?mint1=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&poolType=standard&poolSortField=volume24h&sortType=desc&pageSize=100&page=1',
  );
  assert(r.success && Array.isArray(r.data.data));
  const pools: Pool[] = [];
  for (const p of r.data.data)
    if (
      p.programId === PROGRAM &&
      valid(p.id) &&
      p.mintA?.programId === TOKEN &&
      p.mintB?.programId === TOKEN
    ) {
      const asset = p.mintA.address === USDC ? p.mintB : p.mintA;
      const name =
        String(asset.symbol || '')
          .replace(/[^A-Za-z0-9._-]/g, '')
          .slice(0, 14) || p.id.slice(0, 6);
      if (!pools.some((x) => x.id === p.id)) pools.push({ id: p.id, name });
    }
  return pools;
}
export async function sample(pools: Pool[], minSlot = 0): Promise<Batch> {
  assert(pools.length <= 12 && new Set(pools.map((x) => x.id)).size === pools.length);
  const first = await multi(
    pools.map((x) => x.id),
    minSlot,
  );
  const refs = new Map<string, Address>(),
    excluded: Batch['excluded'] = [];
  const reject = (p: Pool, e: unknown) =>
    excluded.push({
      ...p,
      reason: String((e as Error).message)
        .split('\n')[0]
        .slice(0, 64),
    });
  for (const p of pools)
    try {
      refs.set(p.id, addresses(p.id, binary(first.accounts.get(p.id) ?? null, PROGRAM, 637, 'PoolState')));
    } catch (e) {
      reject(p, e);
    }
  const requested = Date.now();
  const ids = [
    ...new Set(
      [...refs.values()].flatMap(({ id, config, vault0, vault1, lp, mint0, mint1 }) => [
        id,
        config,
        vault0,
        vault1,
        lp,
        mint0,
        mint1,
      ]),
    ),
  ];
  const { slot, accounts } = await multi(ids, first.slot);
  const stamp = await rpc('getBlockTime', [slot]);
  const at = Date.now();
  assert(
    at - requested < 10000 && Number.isSafeInteger(stamp) && Math.abs(stamp * 1000 - at) < 20000,
    'Stale RPC clock',
  );
  const rows: Observation[] = [];
  for (const p of pools)
    if (refs.has(p.id))
      try {
        rows.push(decode(p, refs.get(p.id)!, accounts, slot, requested, at));
      } catch (e) {
        reject(p, e);
      }
  return { at, slot, rows, excluded, discovered: pools.length };
}

// Holder accounts are sampled, not an ownership census. Keep unknowns explicit.
export type Diligence = {
  at: number;
  slot: number;
  mint: string;
  pool: string;
  sampleOwners: number | null;
  largestTenPct: number | null;
  creatorInSample: boolean | null;
  signature: string | null;
  flow: 'buy' | 'sell' | 'unknown';
  wallet: string | null;
};
async function holders(row: Observation) {
  const h = await rpc('getTokenLargestAccounts', [row.mint, { commitment: 'confirmed' }]);
  const list: string[] = h.value.map((v: { address: string }) => v.address);
  assert(
    list.length > 0 && list.length <= 20 && new Set(list).size === list.length && h.context.slot >= row.slot,
  );
  const { accounts, slot } = await multi([...list, row.mint, row.id], h.context.slot);
  const b = binary(accounts.get(row.id) ?? null, PROGRAM, 637, 'PoolState');
  const refs = addresses(row.id, b);
  const supply = mint(accounts.get(row.mint) ?? null, row.decimals).supply;
  assert(supply === BigInt(row.supply) && supply > 0n);
  const owners = new Map<string, bigint>();
  for (const address of list) {
    if ([refs.vault0, refs.vault1].includes(address)) continue;
    const a = binary(accounts.get(address) ?? null, TOKEN, 165);
    assert(key(a, 0) === row.mint);
    const owner = key(a, 32);
    owners.set(owner, (owners.get(owner) ?? 0n) + a.readBigUInt64LE(64));
  }
  const sum = [...owners.values()]
    .sort((a, b) => (a > b ? -1 : a === b ? 0 : 1))
    .slice(0, 10)
    .reduce((a, b) => a + b, 0n);
  assert(sum <= supply);
  return {
    slot,
    sampleOwners: owners.size,
    largestTenPct: Number((sum * 10000n) / supply) / 100,
    creatorInSample: owners.has(row.creator),
  };
}
export async function inspect(row: Observation, checkHolders = true): Promise<Diligence> {
  const detail: Diligence = {
    at: Date.now(),
    slot: row.slot,
    mint: row.mint,
    pool: row.id,
    sampleOwners: null,
    largestTenPct: null,
    creatorInSample: null,
    signature: null,
    flow: 'unknown',
    wallet: null,
  };
  if (checkHolders)
    try {
      Object.assign(detail, await holders(row));
      detail.at = Date.now();
    } catch {
      /* Unknown is never a pass */
    }
  const slot = detail.slot;
  try {
    const logs = await rpc('getSignaturesForAddress', [row.id, { limit: 4, commitment: 'confirmed' }]);
    const last = logs.find((s: any) => s.err === null && s.slot <= slot && s.slot > slot - 160);
    if (!last) return detail;
    const tx = await rpc('getTransaction', [
      last.signature,
      { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 },
    ]);
    if (tx.meta?.err !== null || tx.slot !== last.slot || tx.transaction.signatures[0] !== last.signature)
      return detail;
    const keys = tx.transaction.message.accountKeys;
    if (!keys.some((k: any) => k.pubkey === PROGRAM) || !keys.some((k: any) => k.pubkey === row.id))
      return detail;
    const delta = (vault: string) => {
      const i = keys.findIndex((k: any) => k.pubkey === vault);
      assert(i >= 0);
      const balance = (v: any[]) => BigInt(v.find((x) => x.accountIndex === i).uiTokenAmount.amount);
      return balance(tx.meta.postTokenBalances) - balance(tx.meta.preTokenBalances);
    };
    const reserves = (mint: string) => {
      const matching = tx.meta.preTokenBalances.filter(
        (x: any) =>
          x.mint === mint &&
          keys[x.accountIndex]?.pubkey === (mint === USDC ? row.quoteVault : row.assetVault),
      );
      assert(matching.length === 1);
      return delta(keys[matching[0].accountIndex].pubkey);
    };
    const d0 = reserves(USDC),
      d1 = reserves(row.mint);
    if (d0 * d1 >= 0n) return detail;
    detail.signature = last.signature;
    detail.wallet = keys.find((k: any) => k.signer)?.pubkey ?? null;
    detail.flow = d0 > 0n ? 'buy' : 'sell';
    detail.at = Date.now();
  } catch {
    /* The holder observation does not imply a verified swap. */
  }
  return detail;
}

export async function launches() {
  const r = await getJSON('https://api.geckoterminal.com/api/v2/networks/solana/new_pools?page=1');
  assert(Array.isArray(r.data));
  const at = Date.now();
  return {
    at,
    rows: r.data.slice(0, 16).flatMap((v: any) => {
      const a = v.attributes;
      const mint = String(v.relationships?.base_token?.data?.id ?? '').replace(/^solana_/, '');
      const opened = Date.parse(a?.pool_created_at);
      const id = a?.address;
      if (!valid(id) || !valid(mint) || !Number.isFinite(opened) || opened > at || at - opened > 86400000)
        return [];
      return [
        {
          id,
          mint,
          name: String(a.name)
            .replace(/[^A-Za-z0-9._ /-]/g, '')
            .slice(0, 32),
          opened,
          venue: String(v.relationships?.dex?.data?.id ?? '').slice(0, 40),
        },
      ];
    }) as { id: string; mint: string; name: string; opened: number; venue: string }[],
  };
}
