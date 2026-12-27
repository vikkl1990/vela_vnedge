import {
  forwardNames,
  type Bar,
  type ForwardName,
  type ForwardView,
} from "../../shared/meme.ts";
import { step } from "../scanners.ts";
import {
  filterReason,
  signals,
  type Breakout,
  type Sample,
  type Setup,
} from "./rules.ts";

const minute = 60_000,
  day = 1440 * minute,
  initial = 1000;
const round = (p: number, d: number, tick: number) =>
  (d === 1 ? Math.ceil(p / tick - 1e-9) : Math.floor(p / tick + 1e-9)) * tick;
type Position = Setup & {
  time: number;
  entry: number;
  qty: number;
  margin: number;
  fee: number;
  risk: number;
  target: number;
  guard: number;
  due: number;
  through: number;
  mark: number;
  exit?: { at: number; reason: "stop" | "target" | "trail" | "time" };
};
type Account = {
  name: ForwardName;
  pending: Setup[];
  positions: Position[];
  setups: number;
  rejected: number;
  filtered: number;
  incomplete: number;
  closed: number;
  wins: number;
  gains: number;
  losses: number;
  daily: {
    at: number;
    equity: number;
    count: number;
    mean: number;
    m2: number;
  };
};
function portfolio(name: ForwardName): Account {
  return {
    name,
    pending: [],
    positions: [],
    setups: 0,
    rejected: 0,
    filtered: 0,
    incomplete: 0,
    closed: 0,
    wins: 0,
    gains: 0,
    losses: 0,
    daily: { at: 0, equity: initial, count: 0, mean: 0, m2: 0 },
  };
}
export function start(account: number, now: number) {
  return {
    account,
    since: now,
    through: Math.floor(now / minute) * minute,
    scanned: 0,
    expected: 0,
    missed: 0,
    watches: [] as Breakout[],
    portfolios: forwardNames.map(portfolio),
  };
}
export type State = ReturnType<typeof start>;
type RecordEvent = (
  strategy: ForwardName,
  kind: string,
  detail: object,
) => void;
const net = (p: Account) => p.gains - p.losses;
const cash = (p: Account) =>
  initial + net(p) - p.positions.reduce((n, x) => n + x.fee, 0);
const isBand = (p: Account) =>
  p.name === forwardNames[1] || p.name === forwardNames[3];
const filtered = (p: Account) =>
  p.name === forwardNames[2] || p.name === forwardNames[3];

function admit(p: Account, s: Setup, m: Sample | undefined, log: RecordEvent) {
  const { asset: a, sign: d, at, stop, tf, ref } = s;
  const reject = (reason: string) => {
    p.rejected++;
    log(p.name, "rejected", { ...s, reason });
  };
  // The minute opening at confirmation + 60s is first known after it closes.
  const time = at + minute,
    b = m?.bars.at(-1),
    prior = m?.bars.at(-2);
  if (
    !m ||
    !b ||
    !prior ||
    b.time !== time ||
    prior.time !== at ||
    !b.volume ||
    !prior.volume
  )
    return reject("missing or inactive entry minute");
  if (
    !m.asset.active ||
    m.asset.maxLev < 5 ||
    m.asset.id !== a.id ||
    m.asset.tick !== a.tick ||
    m.asset.cv !== a.cv ||
    m.asset.fee !== a.fee
  )
    return reject("contract changed");
  if (p.positions.some((x) => x.asset.symbol === a.symbol))
    return reject("occupied symbol");
  const entry = round(b.open * (1 + d * 0.0002), d, a.tick),
    opp = round(b.open * (1 - d * 0.0002), -d, a.tick);
  const dist = d * (entry - stop),
    f = a.fee * 1.18;
  if (
    stop <= 0 ||
    d * (opp - stop) <= 1e-8 * a.tick ||
    dist / entry + m.asset.maintenance >= 0.2 ||
    Math.abs(entry / ref - 1) > 0.015
  )
    return reject("stop or drift");
  if (isBand(p) && dist < 4 * entry * (2 * f + 0.0004))
    return reject("stop inside cost budget");
  const qty = Math.ceil(250 / (entry * a.cv) - 1e-10),
    units = qty * a.cv,
    margin = (entry * units) / 5;
  const fee = entry * units * f,
    risk = (dist + f * (entry + stop)) * units;
  if (
    !Number.isSafeInteger(qty) ||
    qty < 1 ||
    qty > prior.volume * 0.1 ||
    margin < 50 - 1e-8 ||
    margin > 100
  )
    return reject("volume or margin");
  const balance = cash(p),
    cap = Math.min(balance, initial);
  if (
    balance < 700 ||
    p.positions.length >= 10 ||
    risk > 0.01 * cap ||
    p.positions.reduce((n, x) => n + x.risk, risk) > 0.05 * cap ||
    p.positions.reduce((n, x) => n + x.margin, margin + fee) > balance
  )
    return reject("portfolio limit");
  const target =
    Math.round((entry + d * (isBand(p) ? 2 : 3) * dist) / a.tick) * a.tick;
  if (target <= 0 || d * (target - entry) <= 0) return reject("target");
  const x: Position = {
    ...s,
    time,
    entry,
    qty,
    margin,
    fee,
    risk,
    target,
    guard: stop,
    due: time + step(tf) * (isBand(p) ? 12 : 24),
    through: time,
    mark: entry,
  };
  p.positions.push(x);
  log(p.name, "entry", { ...x });
}

// Returns true while the observation still needs a later minute.
function follow(p: Account, x: Position, b: Bar, log: RecordEvent) {
  const { sign: d, asset: a, entry, stop, target } = x;
  x.mark = b.close;
  x.through = b.time + minute;
  if (!x.exit && b.time >= x.due) x.exit = { at: x.due, reason: "time" };
  if (!b.volume) return true;
  if (x.exit) {
    if (b.time < x.exit.at + minute) return true;
    const price = round(b.open * (1 - d * 0.0002), -d, a.tick),
      units = x.qty * a.cv;
    const exitFee =
      b.time - x.time <= 15 * minute ? 0 : price * units * a.fee * 1.18;
    const pnl = d * (price - entry) * units - x.fee - exitFee;
    p.closed++;
    if (pnl > 0) p.wins++;
    p.gains += Math.max(0, pnl);
    p.losses += Math.max(0, -pnl);
    log(p.name, "closed", { ...x, closedAt: b.time, price, exitFee, net: pnl });
    return false;
  }
  const sl = d === 1 ? b.low <= x.guard : b.high >= x.guard;
  const tp = d === 1 ? b.high >= target : b.low <= target;
  if (sl || tp) {
    x.exit = {
      at: x.through,
      reason: sl ? (x.guard === stop ? "stop" : "trail") : "target",
    };
  } else if (isBand(p) && d * (b.close - entry) >= d * (entry - stop)) {
    // Tighten for subsequent bars only. The ATR and R stay fixed at entry.
    const guard = round(b.close - d * x.atr, -d, a.tick);
    if (d * (guard - x.guard) > 0) x.guard = guard;
  }
  return true;
}

function markDay(p: Account, end: number, log: RecordEvent) {
  if ((end + 330 * minute) % day) return; // midnight IST
  const v = p.daily;
  if (p.positions.some((x) => x.through !== end)) {
    v.at = 0;
    return;
  }
  const equity =
    cash(p) +
    p.positions.reduce(
      (n, x) => n + x.sign * (x.mark - x.entry) * x.qty * x.asset.cv,
      0,
    );
  const change =
    v.at === end - day && v.equity > 0 ? equity / v.equity - 1 : null;
  if (change !== null) {
    const delta = change - v.mean;
    v.mean += delta / ++v.count;
    v.m2 += delta * (change - v.mean);
  }
  v.at = end;
  v.equity = equity;
  log(p.name, "midnight", { equity, change });
}

export function advance(
  state: State,
  end: number,
  rows: Sample[],
  expected: number,
  log: RecordEvent,
) {
  if (end <= state.through) return;
  if (end % minute) throw Error("Misaligned minute");
  const current = rows.filter((s) => s.reading.at === end);
  const minutes = new Map(
    current
      .filter((s) => s.reading.tf === "1m")
      .map((s) => [s.asset.symbol, s]),
  );
  const skipped = (end - state.through) / minute - 1;
  state.missed += skipped;
  // An observer outage is not a zero-return day. Re-anchor at the next midnight.
  if (skipped || !current.length) {
    for (const p of state.portfolios) p.daily.at = 0;
  }
  state.scanned = current.length;
  state.expected = expected;
  state.through = end;
  // Only a contiguous sequence can confirm an existing breakout.
  const { momentum, band, next } = signals(current, state.watches, end);
  state.watches = next;
  for (const p of state.portfolios) {
    // Preserve ordering at the open. A same-minute exit cannot fund an entry.
    const pending = p.pending;
    p.pending = [];
    for (const s of pending) {
      if (s.at + 2 * minute > end) p.pending.push(s);
      else admit(p, s, minutes.get(s.asset.symbol), log);
    }
    p.positions = p.positions.filter((x) => {
      const m = minutes.get(x.asset.symbol);
      if (!m && end - x.through <= 96 * minute) return true;
      // Recover brief outages using only the already open observation's path.
      // Never manufacture an exit across a gap or backfill missed setups.
      if (!m || m.asset.id !== x.asset.id || m.bars[0].time > x.through) {
        p.incomplete++;
        log(p.name, "incomplete", x);
        return false;
      }
      for (const b of m.bars) {
        if (b.time < x.through) continue;
        if (!follow(p, x, b, log)) return false;
      }
      return true;
    });
    markDay(p, end, log);
    const candidates = isBand(p) ? band : momentum;
    candidates.sort(
      (a, b) =>
        step(a.tf) - step(b.tf) ||
        a.asset.symbol.localeCompare(b.asset.symbol) ||
        a.origin - b.origin,
    );
    for (const s of candidates) {
      p.setups++;
      const reason = filtered(p) ? filterReason(s) : null;
      if (reason) {
        p.rejected++;
        p.filtered++;
        log(p.name, "rejected", { ...s, reason });
      } else if (p.positions.some((x) => x.asset.symbol === s.asset.symbol)) {
        p.rejected++;
        log(p.name, "rejected", { ...s, reason: "occupied at confirmation" });
      } else {
        p.pending.push(s);
        log(p.name, "setup", s);
      }
    }
  }
}
export function report(state: State): ForwardView {
  const { account, since, through, scanned, expected, missed } = state;
  return {
    version: 1,
    mode: "observation",
    account,
    since,
    through,
    scanned,
    expected,
    missed,
    rows: state.portfolios.map((p) => {
      const { name, setups, rejected, incomplete, closed, wins, daily: v } = p;
      return {
        name,
        setups,
        rejected,
        filtered: p.filtered,
        incomplete,
        closed,
        wins,
        net: net(p),
        open: p.positions.length,
        pending: p.pending.length,
        pf: p.losses ? p.gains / p.losses : null,
        days: v.count,
        sharpe:
          v.count >= 7 && v.m2 > 0 && !incomplete
            ? v.mean / Math.sqrt(v.m2 / (v.count - 1))
            : null,
      };
    }),
  };
}
