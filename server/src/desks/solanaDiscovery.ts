import { setTimeout as wait } from 'node:timers/promises';
import { discover, sample, type Pool, type Observation } from './solanaFeed.ts';
import type { Seen } from './solanaLab.ts';

type Listing = Pool & { volume: number };
export type Universe = { list: Pool[]; priority: Pool[]; leaders?: Pool[] };
const plain = ({ id, name }: Pool): Pool => ({ id, name });
const byVolume = (a: Listing, b: Listing) => b.volume - a.volume || a.id.localeCompare(b.id);

// The discovery pass schedules subscriptions only. Paper never sees these
// quotes, and must independently observe every signal and later fill.
export function rankUniverse(pages: Listing[][], checked: Observation[]): Universe {
  const unique = new Map<string, Listing>();
  for (const page of pages) for (const p of page) if (!unique.has(p.id)) unique.set(p.id, p);
  const list = [...unique.values()].sort(byVolume);
  const qualified = new Set(checked.filter((r) => !r.reason && r.lp && r.lpBurn >= 90).map((x) => x.id));
  const liquid = new Set(checked.filter((r) => !r.reason).map((r) => r.id));
  return {
    list: list.map(plain),
    priority: list.filter((p) => qualified.has(p.id)).map(plain),
    leaders: list.filter((p) => liquid.has(p.id)).map(plain),
  };
}

export async function expandUniverse(seed: Listing[]): Promise<Universe> {
  const pages = [seed];
  for (const [sort, n] of [
    ['volume24h', 2],
    ['liquidity', 1],
    ['liquidity', 2],
    ['liquidity', 3],
    ['liquidity', 4],
    ['liquidity', 5],
  ] as const) {
    await wait(450);
    pages.push(await discover(sort, n));
  }
  const { list } = rankUniverse(pages, []);
  const checked: Observation[] = [];
  // Throttle the background sweep independently of held-pool sampling.
  for (let i = 0; i < list.length; i += 12) {
    await wait(1200);
    const batch = await sample(list.slice(i, i + 12));
    checked.push(...batch.rows);
  }
  return rankUniverse(pages, checked);
}

export function watchPools(universe: Universe, pinned: Pool[], rotation: number) {
  const watch = new Map<string, Pool>();
  const add = (p: Pool) => {
    if (watch.size < 12 && !watch.has(p.id)) watch.set(p.id, plain(p));
  };
  pinned.forEach(add);
  // Reserve room for the most active direct-burn pools AND the native
  // volume leaders. Rotation keeps pairs together for consecutive observations.
  universe.priority.slice(0, 3).forEach(add);
  (universe.leaders?.length ? universe.leaders : universe.list).slice(0, 4).forEach(add);
  const rotate = (ps: Pool[], width: number) => {
    const available = ps.filter((p) => !watch.has(p.id));
    for (let i = 0; i < Math.min(available.length, width); i++)
      add(available[(rotation * width + i) % available.length]);
  };
  rotate(universe.priority, 2);
  rotate(universe.list, 12 - watch.size);
  return [...watch.values()];
}

// One public index read per 50s maximum (1,728/day). The authority and
// pool reads are independent, as are buyer checks and holder freshness.
export class Reviews {
  nextIndex = 0;
  cursor = 0;
  attempted = new Map<string, number>();
  turns = 0;
  choose(rows: Seen[], priority: Pool[], now: number) {
    const available = rows.filter((r) => !r.reason);
    const direct = available.filter((r) => r.lpBurn >= 90);
    const candidates = direct.length ? direct : available;
    // Keep looking for the first signer even while another pool has a buyer.
    const focus = candidates.find((r) => r.pressure) ?? candidates[this.cursor++ % candidates.length];
    if (now < this.nextIndex || !candidates.length) return { focus };
    const last = (r: Seen) => this.attempted.get(r.id) ?? -Infinity;
    const rank = (x: Seen) => {
      const i = priority.findIndex((p) => p.id === x.id);
      return i < 0 ? Infinity : i;
    };
    const urgency = (r: Seen) => (r.pressure ? 2 : r.buyers > 0 ? 1 : 0);
    // Always reserve every third turn for the least recently inspected pool.
    // Retain attempts for several full rotations, beyond proof expiry. Times
    // only affect scheduling and cannot extend the three-minute evidence TTL.
    const fair = this.turns % 3 === 2;
    const holder = candidates
      .filter((r) => now - last(r) >= (urgency(r) ? 95000 : 130000))
      .sort((a, b) => (fair ? 0 : urgency(b) - urgency(a)) || last(a) - last(b) || rank(a) - rank(b))[0];
    if (holder) {
      this.turns++;
      this.nextIndex = now + 50000;
      this.attempted.set(holder.id, now);
      for (const [id, t] of this.attempted) if (now - t > 3600000) this.attempted.delete(id);
    }
    return { focus, holder };
  }
}
