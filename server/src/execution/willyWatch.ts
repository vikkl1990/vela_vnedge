import type {
  EthPrint,
  WillyCell,
  WillyResolution,
  WillyWatchSnapshot,
  WillyLevel,
} from '../../../shared/ethSetupWatch.ts';
import { ETH_SCANNER_PAPER_FRAMES, TF_SECONDS } from '../config.ts';
import type { SignalRow } from '../db.ts';
import type { Bar } from '../data/candleStore.ts';
import type { RunInfo } from '../scanners/engine.ts';
import { pricePlots, references } from './willyLevels.ts';

export type Reader = { id: string; assigned: boolean; inputs?: Record<string, number | boolean | string> };
type Notify = (event: string, cell: WillyCell | WillyResolution, level?: WillyLevel) => void;
type State = { cell: WillyCell; previous?: EthPrint; base: number };
type Decision = Pick<
  SignalRow,
  'id' | 'symbol' | 'scannerId' | 'tf' | 'kind' | 'side' | 'at' | 'action' | 'barTime'
>;
const key = (id: string, tf: string) => id + '/' + tf;
const span = (tf: string) => TF_SECONDS[tf] * 1000;
export function liveStamp(run: RunInfo, now: number) {
  const stamp = run.funnel?.ethClose;
  const ms = span(run.tf);
  return (
    run.symbol === 'ETHUSD' &&
    ETH_SCANNER_PAPER_FRAMES.includes(run.tf) &&
    !run.error &&
    run.barTime === Math.floor(now / ms) * ms - ms &&
    stamp?.source === 'live' &&
    stamp.at === run.at &&
    run.at >= run.barTime + ms &&
    Number.isSafeInteger(stamp.completedAt) &&
    stamp.completedAt >= run.at &&
    stamp.completedAt <= now
  );
}

// The same accepted trade stream drives all observers. A closed-bar price
// reference is never an order instruction or an invented Pine signal.
export class WillyWatch {
  private cells = new Map<string, State>();
  private awaiting = new Map<string, WillyCell>();
  private recent: WillyResolution[] = [];
  private latest?: EthPrint;
  private notify: Notify;
  private frames = new Map<string, number>();
  constructor(notify: Notify = () => {}) {
    this.notify = notify;
  }

  hasFrame(tf: string, now: number) {
    return (this.frames.get(tf) ?? 0) > now;
  }

  disconnect() {
    this.latest = undefined;
    for (const s of this.cells.values()) {
      s.cell.partial = true;
      s.previous = undefined;
    }
  }
  clear() {
    this.cells.clear();
    this.awaiting.clear();
    this.frames.clear();
    this.latest = undefined;
  }
  invalidate(tf: string) {
    this.frames.delete(tf);
    // Keep the print in history when a feed recovery invalidates the
    // reference. Never attach a later close to that interrupted observation.
    const interrupted = (c: WillyCell) => {
      if (c.assigned) this.finish({ ...c, partial: true }, Date.now(), 'unverified');
    };
    for (const [k, s] of this.cells) {
      if (s.cell.tf !== tf) continue;
      this.cells.delete(k);
      interrupted(s.cell);
    }
    for (const [k, c] of this.awaiting) {
      if (c.tf !== tf) continue;
      this.awaiting.delete(k);
      interrupted(c);
    }
  }
  frame(tf: string, bars: Bar[], readers: Reader[], now = Date.now(), partial = false) {
    if (!ETH_SCANNER_PAPER_FRAMES.includes(tf) || this.hasFrame(tf, now)) return false;
    const ms = span(tf),
      start = Math.floor(now / ms) * ms;
    const bar = bars.at(-1);
    if (
      !bar ||
      bars.length < 60 ||
      bars.length > 3000 ||
      !bars.every(
        (b, i) =>
          b.time === start - (bars.length - i) * ms &&
          [b.open, b.high, b.low, b.close, b.volume].every(Number.isFinite) &&
          b.volume >= 0 &&
          b.low > 0 &&
          b.high >= Math.max(b.open, b.close) &&
          b.low <= Math.min(b.open, b.close),
      )
    )
      return false;
    for (const [k, s] of this.cells) {
      const old = s.cell;
      if (old.tf !== tf) continue;
      this.cells.delete(k);
      if (old.assigned && old.closeAt === start) this.awaiting.set(k, old);
      else if (old.assigned && old.levels.some((l) => l.cross)) this.finish(old, now, 'unverified');
    }
    for (const reader of readers) {
      const { levels, unavailable } = references(reader.id, bars, now, reader.inputs);
      const cell: WillyCell = {
        scannerId: reader.id,
        tf,
        assigned: reader.assigned,
        levels,
        unavailable,
        closeAt: start + ms,
        partial,
      };
      // Only use an immediately preceding observed print as a baseline.
      const last = this.latest;
      const before = last && now - last.receivedAt <= 5000 && last.exchangeAt <= now ? last : undefined;
      if (before && before.exchangeAt >= start)
        for (const l of levels) {
          if (
            (bar.close <= l.price && before.price > l.price) ||
            (bar.close >= l.price && before.price < l.price)
          )
            l.before = before;
        }
      this.cells.set(key(reader.id, tf), { cell, previous: before, base: bar.close });
    }
    this.frames.set(tf, start + ms);
    return true;
  }
  private finish(cell: WillyCell, now: number, status: WillyResolution['status'], entry?: Decision) {
    if (!entry && !cell.levels.some((l) => l.cross)) return;
    const r: WillyResolution = {
      ...cell,
      endedAt: now,
      status,
      decisionId: entry?.id,
      long: entry ? entry.side === 'long' : undefined,
      reason: entry?.action.slice(0, 150),
    };
    this.recent.unshift(r);
    if (this.recent.length > 96) this.recent.pop();
    this.notify('resolved', r);
  }

  // Resolve the preceding observation by exact live scanner, frame, close
  // and run window. The decision is displayed separately from its context.
  scan(id: string, run: RunInfo, rows: Decision[], plots: Map<string, number>, now = Date.now()) {
    if (!liveStamp(run, now)) return;
    const k = key(id, run.tf),
      s = this.cells.get(k);
    const ms = span(run.tf),
      start = run.barTime! + ms;
    if (!s?.cell.assigned || s.cell.closeAt !== start + ms) return;
    const old = this.awaiting.get(k);
    if (old && old.closeAt === start) {
      this.awaiting.delete(k);
      const entries = rows.filter(
        (r) =>
          r.symbol === 'ETHUSD' &&
          r.scannerId === id &&
          r.tf === run.tf &&
          r.barTime === run.barTime &&
          r.at >= run.at &&
          r.at <= run.funnel!.ethClose!.completedAt &&
          r.kind === 'entry' &&
          (r.side === 'long' || r.side === 'short'),
      );
      if (!entries.length) this.finish(old, now, run.funnel?.events.entries ? 'unverified' : 'quiet');
      for (const entry of entries) this.finish(old, now, 'entry', entry);
    }
    const extra = pricePlots(id, plots, now);
    for (const l of extra) {
      if (s.cell.levels.some((o) => o.price === l.price || o.label === l.label)) continue;
      const prev = s.previous;
      if (
        prev &&
        prev.exchangeAt >= start &&
        ((prev.price > l.price && s.base <= l.price) || (prev.price < l.price && s.base >= l.price))
      )
        l.before = prev;
      s.cell.levels.push(l);
      delete s.cell.unavailable;
    }
  }

  trade(t: EthPrint) {
    const last = this.latest;
    const gap = last && t.receivedAt - last.receivedAt > 5000;
    this.latest = t;
    for (const s of this.cells.values()) {
      const c = s.cell,
        start = c.closeAt - span(c.tf);
      if (
        t.exchangeAt < start ||
        t.receivedAt < start ||
        t.exchangeAt >= c.closeAt ||
        t.receivedAt >= c.closeAt
      )
        continue;
      const prev = gap ? undefined : s.previous;
      if (gap) c.partial = true;
      s.previous = t;
      for (const l of c.levels) {
        if (t.exchangeAt < l.from || t.receivedAt < l.from) {
          if (
            !l.before &&
            ((s.base <= l.price && t.price > l.price) || (s.base >= l.price && t.price < l.price))
          )
            l.before = t;
          continue;
        }
        if (t.price === l.price && !l.touch) l.touch = t;
        if (l.cross) {
          if (!l.returned && (l.cross.up ? t.price <= l.price : t.price >= l.price)) {
            l.returned = t;
            if (c.assigned) this.notify('returned', c, l);
          }
          continue;
        }
        if (!prev) continue;
        const up = t.price > l.price && prev.price <= l.price;
        if (!up && !(t.price < l.price && prev.price >= l.price)) continue;
        l.cross = { ...t, up };
        if (c.assigned) this.notify('crossed', c, l);
      }
    }
  }
  snapshot(now: number): WillyWatchSnapshot {
    for (const [k, c] of this.awaiting)
      if (now >= c.closeAt + 30000) {
        this.awaiting.delete(k);
        this.finish(c, now, 'unverified');
      }
    return {
      cells: Array.from(this.cells.values(), (s) => s.cell).filter((c) => c.closeAt > now),
      recent: this.recent,
    };
  }
}
