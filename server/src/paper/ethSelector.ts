import type { Db } from '../db.ts';
import type { EthSelectorReport, SelectorBand, SelectorNote } from '../../../shared/ethSelector.ts';

export const SELECTOR_VERSION = 2;
/** A refused signal is followed this long before its outcome is recorded as expired. */
export const SELECTOR_HORIZON_MS = 4 * 3_600_000;
/** Other scanners' entry signals this recent count toward agreement. */
export const SELECTOR_WINDOW_MS = 15 * 60_000;
const SYMBOL = 'ETHUSD';
const HOUR = 3_600_000;
const SLOW_FRAMES = ['15m', '30m', '1h', '4h'];

export function initEthSelector(db: Db) {
  db.run(`CREATE TABLE IF NOT EXISTS eth_selector (signal_id INTEGER PRIMARY KEY, at INTEGER NOT NULL,
    scanner_id TEXT NOT NULL, tf TEXT NOT NULL, side TEXT NOT NULL, same INTEGER NOT NULL, opposite INTEGER NOT NULL,
    frames INTEGER NOT NULL, trend INTEGER, version INTEGER NOT NULL)`);
  db.run('CREATE INDEX IF NOT EXISTS idx_eth_selector_at ON eth_selector(at)');
  // Version 2 adds the planned trade and what a refused signal went on to do.
  const have = new Set(
    db.all<{ name: string }>("SELECT name FROM pragma_table_info('eth_selector')").map((c) => c.name),
  );
  for (const [name, type] of [
    ['price', 'REAL'],
    ['sl', 'REAL'],
    ['tp1', 'REAL'],
    ['cost_frac', 'REAL'],
    ['reward', 'REAL'],
    ['outcome', 'TEXT'],
    ['outcome_at', 'INTEGER'],
    ['outcome_r', 'REAL'],
  ])
    if (!have.has(name)) db.run(`ALTER TABLE eth_selector ADD COLUMN ${name} ${type}`);
}

/** Round-trip fees as a fraction of notional for a frame: maker in on limit-entry frames, taker out always. */
export function ethRoundTripCost(
  paper: { feeRatePct: number; makerFeeRatePct?: number; feeTaxPct?: number },
  limitFrames: string[] | undefined,
  tf: string,
): number {
  const taker = paper.feeRatePct,
    entry = limitFrames?.includes(tf) ? (paper.makerFeeRatePct ?? taker) : taker;
  return ((entry + taker) * (1 + (paper.feeTaxPct ?? 0) / 100)) / 100;
}

/**
 * Reward to the first target per unit of risk, both after round-trip costs. Null when the signal
 * publishes no stop or no target, or when the stop is on the wrong side of the price.
 */
export function netReward(
  side: Side,
  price: number | null | undefined,
  sl: number | null | undefined,
  tp1: number | null | undefined,
  costFrac: number,
): number | null {
  if (!(price && price > 0) || !(sl && sl > 0) || !(tp1 && tp1 > 0)) return null;
  const d = side === 'long' ? 1 : -1,
    cost = price * costFrac,
    risk = d * (price - sl);
  if (!(risk > 0)) return null;
  return (d * (tp1 - price) - cost) / (risk + cost);
}

type Side = 'long' | 'short';
export type SelectorSignal = { scannerId: string; tf: string; side: Side };
export type SelectorScore = {
  /** Other scanners pointing the same way, the opposite way, and the other frames the same-side ones span. */
  same: number;
  opposite: number;
  frames: number;
  /** -2 against the hourly trend, 0 mixed, +2 with it; null when the hourly candles cannot say. */
  trend: number | null;
};

/**
 * The hourly trend from closed 1h bars: +1 when the last close is above its 24-hour EMA, else -1,
 * plus +1 when that EMA is above the 96-hour EMA, else -1. Null without 100 consecutive closed hours
 * ending no more than two hours ago: a trend read across a gap or from old bars is not a reading.
 */
export function hourlyTrend(bars: { time: number; close: number }[], at: number): number | null {
  const done = bars.filter((b) => b.time + HOUR <= at && Number.isFinite(b.close) && b.close > 0);
  if (done.length < 100) return null;
  const run = done.slice(-300);
  if (at - (run[run.length - 1].time + HOUR) > 2 * HOUR) return null;
  for (let i = run.length - 99; i < run.length; i++) if (run[i].time - run[i - 1].time !== HOUR) return null;
  const ema = (n: number) => {
    const a = 2 / (n + 1);
    let e = run[0].close;
    for (let i = 1; i < run.length; i++) e = a * run[i].close + (1 - a) * e;
    return e;
  };
  const day = ema(24),
    four = ema(96);
  return (run[run.length - 1].close > day ? 1 : -1) + (day > four ? 1 : -1);
}

/**
 * Closed hourly bars for the trend, from whichever frame the engine actually holds. The desk
 * keeps candles only for frames with a scanner assigned, so 1h is usually absent: an hour's close
 * is then the close of its last 30-minute or 15-minute candle.
 */
export function hourlyBars(
  get: (tf: string, limit: number) => { time: number; close: number }[],
): { time: number; close: number }[] {
  const direct = get('1h', 300);
  if (direct.length >= 100) return direct;
  for (const [tf, minutes] of [
    ['30m', 30],
    ['15m', 15],
  ] as const) {
    const step = minutes * 60_000;
    const hours = get(tf, 1000)
      // The candle that ends on the hour carries that hour's close.
      .filter((b) => (b.time + step) % HOUR === 0)
      .map((b) => ({ time: b.time + step - HOUR, close: b.close }));
    if (hours.length >= 100) return hours;
  }
  return direct;
}

/** Score one signal against the other entry signals of the last 15 minutes. The signal's own cell is not counted. */
export function selectorScore(
  recent: SelectorSignal[],
  sig: SelectorSignal,
  trend: number | null,
): SelectorScore {
  const same = new Set<string>(),
    opposite = new Set<string>(),
    frames = new Set<string>();
  for (const r of recent) {
    if (r.scannerId === sig.scannerId && r.tf === sig.tf) continue;
    if (r.side === sig.side) {
      same.add(r.scannerId);
      frames.add(r.tf);
    } else opposite.add(r.scannerId);
  }
  frames.delete(sig.tf);
  return {
    same: same.size,
    opposite: opposite.size,
    frames: frames.size,
    trend: trend === null ? null : trend * (sig.side === 'long' ? 1 : -1),
  };
}

/** The candidate rule measured on the 2026 tape. Recorded and reported only; nothing trades on it. */
export const isCandidate = (s: Pick<SelectorScore, 'same' | 'opposite' | 'trend'>, tf: string) =>
  s.same - s.opposite >= 6 && s.trend === -2 && SLOW_FRAMES.includes(tf);

/** Write the score for one stored ETH entry signal. Returns it, or null when the signal was already scored. */
export function recordEthSelector(
  db: Db,
  sig: SelectorSignal & {
    signalId: number;
    at: number;
    /** The signal's own reference price, stop and first target, and the round-trip cost for its frame. */
    price?: number | null;
    sl?: number | null;
    tp1?: number | null;
    costFrac?: number;
  },
  hourBars: { time: number; close: number }[],
): SelectorScore | null {
  const recent = db
    .all<{ scannerId: string; tf: string; side: string }>(
      `SELECT scanner_id scannerId,tf,side FROM signals
       WHERE at>? AND at<=? AND symbol=? AND kind='entry' AND side IN ('long','short') AND id<>?`,
      sig.at - SELECTOR_WINDOW_MS,
      sig.at,
      SYMBOL,
      sig.signalId,
    )
    .map((r) => ({ ...r, side: r.side as Side }));
  const score = selectorScore(recent, sig, hourlyTrend(hourBars, sig.at));
  const done = db.run(
    `INSERT OR IGNORE INTO eth_selector(signal_id,at,scanner_id,tf,side,same,opposite,frames,trend,version,
      price,sl,tp1,cost_frac,reward) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    sig.signalId,
    sig.at,
    sig.scannerId,
    sig.tf,
    sig.side,
    score.same,
    score.opposite,
    score.frames,
    score.trend,
    SELECTOR_VERSION,
    sig.price ?? null,
    sig.sl ?? null,
    sig.tp1 ?? null,
    sig.costFrac ?? null,
    sig.costFrac === undefined ? null : netReward(sig.side, sig.price, sig.sl, sig.tp1, sig.costFrac),
  );
  return done.changes ? score : null;
}

type Open = {
  id: number;
  at: number;
  side: Side;
  price: number;
  sl: number;
  tp1: number | null;
  cost: number;
  reward: number | null;
};
/**
 * The skipped-trade record: for signals the desk did not turn into a position, follow closed
 * one-minute candles from the signal and record which came first, the stop or the first target.
 * A candle that touches both counts as the stop. After four hours without either it is recorded
 * as expired at that close. It assumes a fill at the signal's own price, which a refused order
 * never had, so it is a reference, not a result.
 */
export function resolveSkippedOutcomes(
  db: Db,
  bars: { time: number; high: number; low: number; close: number }[],
  now: number,
  limit = 300,
): number {
  const rows = db.all<Open>(
    `SELECT e.signal_id id,e.at,e.side,e.price,e.sl,e.tp1,COALESCE(e.cost_frac,0) cost,e.reward
     FROM eth_selector e LEFT JOIN positions p ON p.signal_id=e.signal_id AND p.bt=0
     WHERE e.outcome IS NULL AND e.price IS NOT NULL AND e.sl IS NOT NULL AND e.at<=? AND p.id IS NULL
     ORDER BY e.at LIMIT ?`,
    now - 60_000,
    limit,
  );
  let done = 0;
  const write = (id: number, outcome: string, at: number, r: number | null) => {
    db.run(
      'UPDATE eth_selector SET outcome=?,outcome_at=?,outcome_r=? WHERE signal_id=?',
      outcome,
      at,
      r,
      id,
    );
    done++;
  };
  for (const r of rows) {
    const d = r.side === 'long' ? 1 : -1,
      risk = d * (r.price - r.sl),
      cost = r.price * r.cost,
      end = r.at + SELECTOR_HORIZON_MS;
    if (!(risk > 0)) {
      write(r.id, 'invalid', now, null);
      continue;
    }
    const first = bars.findIndex((b) => b.time >= r.at);
    // The candle store no longer reaches back to the signal: say so instead of judging from later bars.
    if (first < 0 || bars[first].time - r.at > 120_000) {
      if (now > end) write(r.id, 'unknown', now, null);
      continue;
    }
    for (let i = first; i < bars.length; i++) {
      const b = bars[i];
      if (i > first && b.time - bars[i - 1].time !== 60_000) {
        write(r.id, 'unknown', b.time, null);
        break;
      }
      if (b.time >= end) {
        const last = bars[i - 1] ?? b;
        write(r.id, 'expired', end, (d * (last.close - r.price) - cost) / (risk + cost));
        break;
      }
      if (d > 0 ? b.low <= r.sl : b.high >= r.sl) {
        write(r.id, 'stop', b.time + 60_000, -1);
        break;
      }
      if (r.tp1 !== null && (d > 0 ? b.high >= r.tp1 : b.low <= r.tp1)) {
        write(r.id, 'target', b.time + 60_000, r.reward);
        break;
      }
    }
  }
  return done;
}

type Row = {
  tf: string;
  same: number;
  opposite: number;
  trend: number | null;
  reward: number | null;
  outcome: string | null;
  outcomeR: number | null;
  status: string | null;
  net: number | null;
};
const REWARD: [string, string, (r: number | null) => boolean][] = [
  ['none', 'No stop or target published', (r) => r === null],
  ['negative', 'First target closer than the fees', (r) => r !== null && r < 0],
  ['0-0.5', 'Under half the risk', (r) => r !== null && r >= 0 && r < 0.5],
  ['0.5-1', 'Half to one times the risk', (r) => r !== null && r >= 0.5 && r < 1],
  ['1-2', 'One to two times the risk', (r) => r !== null && r >= 1 && r < 2],
  ['2+', 'Two times the risk or more', (r) => r !== null && r >= 2],
];
const AGREEMENT: [string, string, (n: number) => boolean][] = [
  ['opposed', 'More scanners opposite than agreeing', (n) => n < 0],
  ['none', 'No net agreement', (n) => n === 0],
  ['1-2', '1 to 2 more agreeing', (n) => n >= 1 && n <= 2],
  ['3-5', '3 to 5 more agreeing', (n) => n >= 3 && n <= 5],
  ['6-9', '6 to 9 more agreeing', (n) => n >= 6 && n <= 9],
  ['10+', '10 or more agreeing', (n) => n >= 10],
];
const TREND: [string, string, (t: number | null) => boolean][] = [
  ['against', 'Against the hourly trend', (t) => t === -2],
  ['mixed', 'Hourly trend mixed', (t) => t === 0],
  ['with', 'With the hourly trend', (t) => t === 2],
  ['unknown', 'Hourly trend unavailable', (t) => t === null],
];

/** The selector's figures for a page of signals, keyed by signal id. Empty before the engine has created the table. */
export function selectorNotes(db: Db, ids: number[]): Map<number, SelectorNote> {
  const out = new Map<number, SelectorNote>();
  if (!ids.length) return out;
  try {
    for (const r of db.all<{
      id: number;
      reward: number | null;
      outcome: string | null;
      outcomeR: number | null;
    }>(
      `SELECT signal_id id,reward,outcome,outcome_r outcomeR FROM eth_selector WHERE signal_id IN (${ids.map(() => '?').join(',')})`,
      ...ids,
    ))
      out.set(r.id, { reward: r.reward, outcome: r.outcome, outcomeR: r.outcomeR });
  } catch {
    // No selector table or columns yet: decision rows are simply shown without the note.
  }
  return out;
}

/** What the desk did with the signals of each score band. Read-only. */
export function ethSelectorReport(db: Db, from: number, to: number, now: number): EthSelectorReport {
  let rows: Row[] = [],
    since: number | null = null;
  try {
    rows = db.all<Row>(
      `SELECT e.tf,e.same,e.opposite,e.trend,e.reward,e.outcome,e.outcome_r outcomeR,p.status,
        CASE WHEN p.status='closed' THEN p.realized_pnl-p.fees END net
       FROM eth_selector e LEFT JOIN positions p ON p.signal_id=e.signal_id AND p.bt=0 AND p.status IN ('open','closed')
       WHERE e.at>=? AND e.at<?`,
      from,
      to,
    );
    since = db.get<{ at: number | null }>('SELECT min(at) at FROM eth_selector')?.at ?? null;
  } catch {
    // The table is created by the engine process; before its first start there is nothing to report.
  }
  const band = (key: string, label: string, pick: (r: Row) => boolean): SelectorBand => {
    const b: SelectorBand = {
      key,
      label,
      signals: 0,
      opened: 0,
      closed: 0,
      wins: 0,
      net: 0,
      skipped: { resolved: 0, targets: 0, stops: 0, sumR: 0 },
    };
    for (const r of rows) {
      if (!pick(r)) continue;
      b.signals++;
      if (r.status) b.opened++;
      // What a refused signal went on to do, where the stop or the first target was reached or four hours passed.
      else if (r.outcome === 'target' || r.outcome === 'stop' || r.outcome === 'expired') {
        b.skipped.resolved++;
        if (r.outcome === 'target') b.skipped.targets++;
        if (r.outcome === 'stop') b.skipped.stops++;
        b.skipped.sumR += r.outcomeR ?? 0;
      }
      if (r.status === 'closed' && r.net !== null && Number.isFinite(r.net)) {
        b.closed++;
        if (r.net > 0) b.wins++;
        b.net += r.net;
      }
    }
    return b;
  };
  return {
    at: now,
    from,
    to,
    since,
    version: SELECTOR_VERSION,
    candidate: band('candidate', '6+ agreeing, against the hourly trend, on 15m or longer', (r) =>
      isCandidate(r, r.tf),
    ),
    agreement: AGREEMENT.map(([k, l, f]) => band(k, l, (r) => f(r.same - r.opposite))),
    trend: TREND.map(([k, l, f]) => band(k, l, (r) => f(r.trend))),
    reward: REWARD.map(([k, l, f]) => band(k, l, (r) => f(r.reward))),
  };
}
