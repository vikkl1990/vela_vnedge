import type { EthPrint, EthWatch, EthWatchResult, EthWatchSnapshot } from '../../../shared/ethSetupWatch.ts';
import { ETH_SCANNER_PAPER_FRAMES, TF_SECONDS } from '../config.ts';
import type { SignalRow } from '../db.ts';
import type { WsTrade } from '../delta/ws.ts';
import type { RunInfo } from '../scanners/engine.ts';
import { ETH_STRAT } from '../scanners/ethStrat.ts';
import { isExecutableTrade } from './tradeFreshness.ts';

type Receipt = Pick<
  SignalRow,
  'id' | 'symbol' | 'scannerId' | 'tf' | 'kind' | 'at' | 'barTime' | 'message' | 'side' | 'action'
>;
const span = (tf: string) => TF_SECONDS[tf] * 1000;
const beyond = (w: EthWatch, p: number) => (w.long ? p > w.trigger : p < w.trigger);
type Notify = (event: string, watch: EthWatch | EthWatchResult) => void;

/** Only STRAT currently publishes an explicit pending state, origin and expiry.
 * Accept the scanner's emitted events for this exact live run, never inferred levels. */
function parse(row: Receipt, run: RunInfo) {
  if (
    row.symbol !== 'ETHUSD' ||
    row.scannerId !== ETH_STRAT ||
    row.tf !== run.tf ||
    row.barTime !== run.barTime ||
    row.at < run.at ||
    row.at > run.funnel!.ethClose!.completedAt ||
    !['info', 'entry'].includes(row.kind) ||
    row.message.length > 4096
  )
    return;
  try {
    const m = JSON.parse(row.message);
    const ms = span(run.tf);
    if (
      m?.ind !== 'STRAT' ||
      m.v !== '1.9.0' ||
      m.sym !== 'ETHUSD' ||
      !Number.isSafeInteger(m.setupTime) ||
      m.setupTime <= 0 ||
      m.setupTime % ms ||
      m.setupTime > row.barTime ||
      typeof m.action !== 'string'
    )
      return;
    if (
      m.action === 'setup_end' &&
      row.kind === 'info' &&
      (m.tf === undefined || String(m.tf) === run.tf.slice(0, -1)) &&
      ['expired', 'replaced', 'invalidated'].includes(m.ethReason)
    ) {
      return {
        type: 'end' as const,
        origin: Number(m.setupTime),
        row,
        reason: m.ethReason as 'expired' | 'replaced' | 'invalidated',
      };
    }
    if (String(m.tf) !== run.tf.slice(0, -1) || !/^(setup|watch|trigger)_(bull|bear)$/.test(m.action)) return;
    const long = m.action.endsWith('bull');
    if (m.action.startsWith('trigger_')) {
      if (row.kind === 'entry' && row.side !== (long ? 'long' : 'short')) return;
      return {
        type: 'trigger' as const,
        origin: Number(m.setupTime),
        row,
        long,
        reason: String(row.kind === 'entry' ? row.action : m.ethReason || 'scanner context').slice(0, 155),
      };
    }
    const expires = m.setupTime + (m.expiryBars + 1) * ms;
    if (
      row.kind !== 'info' ||
      m.action.startsWith('setup_') !== (m.setupTime === row.barTime) ||
      !Number.isInteger(m.expiryBars) ||
      m.expiryBars < 1 ||
      m.expiryBars > 20 ||
      expires <= row.barTime + ms ||
      ![m.trig, m.stop].every((v) => Number.isFinite(v) && v > 0) ||
      (long ? m.trig <= m.stop : m.trig >= m.stop)
    )
      return;
    return {
      type: 'arm' as const,
      origin: Number(m.setupTime),
      row,
      long,
      expires,
      trigger: Number(m.trig),
      stop: Number(m.stop),
      pattern: String(m.pattern ?? 'STRAT').slice(0, 42),
    };
  } catch {
    return;
  }
}

/** Bounded, engine-local and independent of dashboard connections. No book, DB or order access. */
export class EthSetupWatch {
  private active = new Map<string, EthWatch>();
  private completed = new Map<string, number>();
  private recent: EthWatchResult[] = [];
  private last?: EthPrint;
  private connected = false;
  private liveSince = Infinity;
  private prints: EthPrint[] = [];
  private cursor = 0;
  private seen = new Set<string>();
  private notify: Notify;
  readonly startedAt: number;

  constructor(notify: Notify = () => {}, now = Date.now()) {
    this.notify = notify;
    this.startedAt = now;
  }
  connection(connected: boolean, now = Date.now()) {
    if (connected && !this.connected) this.liveSince = now;
    this.connected = connected;
    if (connected) return;
    this.last = undefined;
    this.seen.clear();
    this.prints = [];
    this.cursor = 0;
    for (const w of this.active.values()) {
      w.partial = true;
      w.last = undefined;
    }
  }

  // The first observed cross is immutable. The current price may have returned
  // to the other side before the browser receives even one snapshot.
  trade(t: WsTrade, now = Date.now()) {
    const at = t.receivedAt ?? now;
    if (
      !this.connected ||
      at < this.liveSince ||
      t.timeMs < this.liveSince ||
      t.symbol !== 'ETHUSD' ||
      !isExecutableTrade(t, at) ||
      !isExecutableTrade(t, now) ||
      at > now ||
      (this.last && (t.timeMs < this.last.exchangeAt || at < this.last.receivedAt))
    )
      return;
    if (t.timeMs !== this.last?.exchangeAt) this.seen.clear();
    const key = t.id ? 'id:' + t.id : [t.price, t.qty, t.aggressor].join('/');
    if (this.seen.has(key) || this.seen.size >= 2048) return;
    this.seen.add(key);
    const print = { price: t.price, exchangeAt: t.timeMs, receivedAt: at };
    const gap = this.last && at - this.last.receivedAt > 5000;
    this.last = print;
    this.prints[this.cursor] = print;
    this.cursor = (this.cursor + 1) % 2048;
    for (const w of this.active.values()) {
      const open = w.nextClose - span(w.tf);
      if (at >= w.nextClose || t.timeMs >= w.nextClose || t.timeMs < open || at < open) continue;
      if (at < w.armedAt || t.timeMs < w.armedAt) {
        if (!w.first && !w.beforeArm && beyond(w, t.price)) w.beforeArm = print;
        continue;
      }
      if (gap) w.partial = true;
      const prev = w.last;
      w.last = print;
      if (t.price === w.trigger && !w.touched) w.touched = print;
      if (!w.first) {
        if (!beyond(w, t.price) || (w.beforeArm && (!prev || beyond(w, prev.price)))) continue;
        const aligned: string[] = [],
          opposing: string[] = [];
        for (const h of this.active.values()) {
          if (span(h.tf) > span(w.tf) && h.armedAt <= t.timeMs && h.nextClose > Math.max(t.timeMs, at))
            (h.long === w.long ? aligned : opposing).push(h.tf);
        }
        w.first = { ...print, closeAt: w.nextClose, aligned, opposing };
        w.extreme = t.price;
        this.notify('crossed', w);
      } else {
        w.extreme = w.long ? Math.max(w.extreme!, t.price) : Math.min(w.extreme!, t.price);
        if (!w.returned && !beyond(w, t.price)) {
          w.returned = print;
          this.notify('returned', w);
        }
      }
    }
    return print;
  }

  private finish(
    w: EthWatch,
    outcome: EthWatchResult['outcome'],
    endedAt: number,
    decisionId?: number,
    reason?: string,
  ) {
    const result = { ...w, outcome, endedAt, decisionId, reason };
    this.active.delete(w.tf);
    this.recent.unshift(result);
    if (this.recent.length > 16) this.recent.pop();
    this.notify(outcome, result);
  }

  scan(run: RunInfo, rows: Receipt[], now = Date.now(), restore = false) {
    const { tf, barTime } = run;
    const stamp = run.funnel?.ethClose;
    if (
      run.symbol !== 'ETHUSD' ||
      !ETH_SCANNER_PAPER_FRAMES.includes(tf) ||
      run.error ||
      !barTime ||
      stamp?.source !== 'live' ||
      stamp.at !== run.at ||
      !Number.isSafeInteger(stamp.completedAt) ||
      stamp.completedAt < run.at ||
      stamp.completedAt > now
    )
      return;
    const ms = span(tf),
      close = barTime + ms;
    if (close !== Math.floor(now / ms) * ms || run.at < close || (this.completed.get(tf) ?? 0) >= close)
      return;
    this.completed.set(tf, close);
    const events = rows.map((r) => parse(r, run)).filter((e) => e !== undefined);
    const arms = events.filter((e) => e.type === 'arm');
    const arm = arms.length === 1 ? arms[0] : undefined;
    const old = this.active.get(tf);
    if (old) {
      const terminal = events.find(
        (e) => e.origin === old.origin && (e.type === 'end' || (e.type === 'trigger' && e.long === old.long)),
      );
      if (old.nextClose !== close) this.finish(old, 'unconfirmed', now);
      else if (terminal?.type === 'trigger')
        this.finish(old, 'confirmed', now, terminal.row.id, terminal.reason);
      else if (terminal?.type === 'end') this.finish(old, terminal.reason, now, terminal.row.id);
      else if (
        arm &&
        arm.origin === old.origin &&
        arm.long === old.long &&
        arm.stop === old.stop &&
        arm.trigger === old.trigger &&
        old.expires === arm.expires
      ) {
        old.nextClose = close + ms;
        this.beforePublication(old, close, now);
        return;
      } else this.finish(old, arm && arm.origin !== old.origin ? 'replaced' : 'unconfirmed', now);
    }
    if (!arm || old?.origin === arm.origin || events.some((e) => e.type !== 'arm' && e.origin === arm.origin))
      return;
    const w: EthWatch = {
      tf,
      origin: arm.origin,
      signalId: arm.row.id,
      long: arm.long,
      pattern: arm.pattern,
      trigger: arm.trigger,
      stop: arm.stop,
      expires: arm.expires,
      armedAt: now,
      nextClose: close + ms,
      partial: restore || arm.origin !== barTime || !this.connected,
    };
    this.beforePublication(w, close, now);
    this.active.set(tf, w);
    if (!restore) this.notify('armed', w);
  }

  // A print seen while Pine ran cannot be re-issued as a new alert, including
  // during the wait for a watch renewal on the next candle.
  private beforePublication(w: EthWatch, close: number, now: number) {
    if (w.first) return;
    if (this.prints.length === 2048 && this.prints[this.cursor].receivedAt > close) w.partial = true;
    for (const p of this.prints) {
      if (p.exchangeAt < close || p.receivedAt < close || p.exchangeAt >= now || !beyond(w, p.price))
        continue;
      if (!w.beforeArm || p.exchangeAt < w.beforeArm.exchangeAt) w.beforeArm = p;
    }
    // Remember which side price was on at publication for a later re-cross.
    if (w.beforeArm && this.last && this.last.exchangeAt >= close) w.last = this.last;
  }

  invalidate(tf: string, now = Date.now()) {
    const watch = this.active.get(tf);
    if (watch) this.finish(watch, 'unconfirmed', now);
    this.completed.delete(tf);
  }
  snapshot(at = Date.now()): EthWatchSnapshot {
    const frames = ETH_SCANNER_PAPER_FRAMES.map((tf): EthWatchSnapshot['frames'][number] => {
      const watch = this.active.get(tf);
      const current = Math.floor(at / span(tf)) * span(tf);
      const status =
        watch && at < watch.nextClose
          ? 'armed'
          : watch && at < watch.nextClose + 30000
            ? 'closing'
            : this.completed.get(tf) === current
              ? 'quiet'
              : 'waiting';
      return {
        tf,
        status,
        book: null,
        watch: status === 'armed' || status === 'closing' ? watch : undefined,
      };
    });
    return {
      at,
      startedAt: this.startedAt,
      connected: this.connected,
      tick: this.connected ? this.last : undefined,
      frames,
      results: this.recent,
    };
  }
}
