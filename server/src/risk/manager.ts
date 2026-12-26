/**
 * Portfolio risk layer (phase 3). Sits between a scanner signal and the paper engine's sizing:
 *   - daily / weekly max-loss kill switches (equity vs period-start equity, UTC day / ISO week),
 *   - manual halt, optional close-all on trip,
 *   - max concurrent positions (total, per symbol, per scanner),
 *   - per-scanner daily loss budget, cooldown after N consecutive losses,
 *   - drawdown-scaled sizing (leverage/risk multiplier from the equity peak),
 *   - regime filter (ATR % floor, no weekend entries),
 *   - BTC-beta exposure cap from a rolling return correlation with BTCUSD.
 * Every veto is returned as a reason string; the engine records it as `rejected:risk <reason>`.
 * State is persisted in the kv table so restarts keep the trip / cooldown / peak bookkeeping.
 */
import { EventEmitter } from 'node:events';
import { ethScannerPaperFor, isEthScalpCell, type AppConfig, type RiskConfig } from '../config.ts';
import type { Bar } from '../data/candleStore.ts';
import type { Db } from '../db.ts';
import { logger } from '../log.ts';
import { efficiencyRatio } from '../paper/backtest.ts';
import type { PaperEngine, RiskEntryRequest, RiskGate } from '../paper/engine.ts';
import { notionalOf } from '../paper/logic.ts';
import type { Side } from '../scanners/extractor.ts';
import { willyContract } from '../scanners/willyContracts.ts';
import { returnCorrelation } from './correlation.ts';
import { recentPairStop } from './reentry.ts';

const log = logger.scoped('risk');
const KV_KEY = 'risk.state';
const ETH_ENTRY_PAUSES_KEY = 'risk.eth-entry-pauses';
const DAY_MS = 86_400_000;

interface Period {
  start: number;
  startEquity: number;
  tripped: boolean;
  trippedAt: number | null;
  trippedPnlPct: number | null;
}
interface ScannerLossState {
  consecutive: number;
  lastLossAt: number | null;
  cooldownUntil: number | null;
}
interface RiskState {
  day: Period;
  week: Period;
  manualHalt: { at: number; reason: string } | null;
  /** Decision 369. Absent while the lock is off; `peak` is the highest equity since it was armed or last unlocked. */
  drawdownLock?: {
    peak: number;
    anchoredAt: number;
    locked: { at: number; equity: number; drawdownPct: number } | null;
  };
  scanners: Record<string, ScannerLossState>;
  /** paper.resetAt seen when the state was built; a paper reset restarts the bookkeeping. */
  paperResetAt: number | null;
}
export interface Rejection {
  at: number;
  scannerId: string;
  symbol: string;
  side: Side;
  reason: string;
}

export interface RiskDeps {
  db: Db;
  paper: PaperEngine;
  /** Candle access for the correlation cap (null disables it). */
  candles: { get(symbol: string, tf: string, opts?: { limit?: number; closedOnly?: boolean }): Bar[] } | null;
  cfgRef: () => AppConfig;
  now?: () => number;
  /** Markets-today verdicts (decision 56); null means no market opinion is applied. */
  marketGate?: { verdict(symbol: string): { allowed: boolean; reasons: string[] } | null } | null;
}

export function utcDayStart(t: number): number {
  return Math.floor(t / DAY_MS) * DAY_MS;
}
/** Monday 00:00 UTC of the week containing `t` (1970-01-01 was a Thursday). */
export function utcWeekStart(t: number): number {
  const day = utcDayStart(t);
  const dow = new Date(day).getUTCDay(); // 0 = Sunday
  const back = (dow + 6) % 7; // days since Monday
  return day - back * DAY_MS;
}
export function isWeekend(t: number): boolean {
  const d = new Date(t).getUTCDay();
  return d === 0 || d === 6;
}

/**
 * The regime gate on one entry, as the account applies it (decision 112: shared with the shadow runner so shadow
 * evidence is refused by the same rule). `bars` are the entry timeframe's closed bars, newest last; null = allowed.
 */
export function regimeRefusal(
  r: RiskConfig['regime'] | undefined,
  scannerId: string,
  req: { at: number; price: number; atr?: number },
  bars: Bar[],
): string | null {
  if (!r?.enabled || (r.exempt ?? []).includes(scannerId)) return null;
  if (r.noWeekend && isWeekend(req.at)) return 'regime: weekend';
  const minAtrPct = r.minAtrPctByScanner?.[scannerId] ?? r.minAtrPct;
  if (minAtrPct > 0 && req.atr !== undefined && req.atr > 0 && req.price > 0) {
    const atrPct = (req.atr / req.price) * 100;
    if (atrPct < minAtrPct) return `regime: ATR ${atrPct.toFixed(2)}% < ${minAtrPct}%`;
  }
  // the whipsaw gate (decision 70): a market that travelled far but went nowhere over the last 20 bars of the entry timeframe
  if ((r.minEr ?? 0) > 0 && bars.length) {
    const er = efficiencyRatio(bars, bars.length - 1, 20);
    if (er !== null && er < r.minEr!) return `regime: choppy (efficiency ${er.toFixed(2)} < ${r.minEr})`;
  }
  return null;
}

export class RiskManager extends EventEmitter implements RiskGate {
  override emit(event: string | symbol, ...args: any[]): boolean {
    if (this.db?.inTransaction) {
      this.db.afterCommit(() => {
        super.emit(event, ...args);
      });
      return this.listenerCount(event) > 0;
    }
    return super.emit(event, ...args);
  }
  checkpoint(): () => void {
    const state = structuredClone(this.st),
      rejections = structuredClone(this.rejections);
    return () => {
      this.st = state;
      this.rejections = rejections;
    };
  }
  private deps: RiskDeps;
  private db: Db;
  private paper: PaperEngine;
  private candles: RiskDeps['candles'];
  private cfgRef: () => AppConfig;
  private now: () => number;
  private st: RiskState;
  private rejections: Rejection[] = [];
  private ethEntryPauses: Set<string>;

  constructor(deps: RiskDeps) {
    super();
    this.deps = deps;
    this.db = deps.db;
    this.paper = deps.paper;
    this.candles = deps.candles;
    this.cfgRef = deps.cfgRef;
    this.now = deps.now ?? (() => Date.now());
    const stored = this.db.kvGet<RiskState>(KV_KEY);
    this.st = stored ?? this.freshState(this.now());
    this.ethEntryPauses = new Set(this.db.kvGet<string[]>(ETH_ENTRY_PAUSES_KEY) ?? []);
    // Adopt old bookkeeping once. Subsequent closes must be receipted with risk state.
    if (!this.db.kvGet('risk.receipts.initialized'))
      this.db.transaction(() => {
        this.db.run(
          "INSERT OR IGNORE INTO risk_close_receipts SELECT id,entry_at FROM positions WHERE bt=0 AND status='closed'",
        );
        this.db.kvSet('risk.receipts.initialized', this.now());
      });
    this.recoverClosedTrades();
    this.tick(this.now());
    this.paper.on(
      'trade',
      (t: { scannerId: string; pnl: number; exitAt: number; exitReason: string | null }) =>
        this.onTradeClosed(t),
    );
    log.info(
      `risk layer ready: day ${this.st.day.tripped ? 'TRIPPED' : 'ok'}, week ${this.st.week.tripped ? 'TRIPPED' : 'ok'}${this.st.manualHalt ? ', MANUAL HALT' : ''}`,
    );
  }

  private get cfg(): RiskConfig {
    return this.cfgRef().risk;
  }

  private freshState(now: number): RiskState {
    const eq = this.paper.equity();
    return {
      day: { start: utcDayStart(now), startEquity: eq, tripped: false, trippedAt: null, trippedPnlPct: null },
      week: {
        start: utcWeekStart(now),
        startEquity: eq,
        tripped: false,
        trippedAt: null,
        trippedPnlPct: null,
      },
      manualHalt: null,
      scanners: {},
      paperResetAt: this.db.kvGet<number>('paper.resetAt') ?? null,
    };
  }

  private save() {
    this.db.kvSet(KV_KEY, this.st);
  }

  // ---- period bookkeeping ----

  /** Roll UTC day / week windows, track the equity peak, trip kill switches. Safe to call often. */
  tick(now = this.now()): void {
    if (!this.db.inTransaction) {
      const restore = this.checkpoint();
      try {
        return this.db.transaction(() => this.tick(now));
      } catch (e) {
        restore();
        throw e;
      }
    }
    const resetAt = this.db.kvGet<number>('paper.resetAt') ?? null;
    if (resetAt !== this.st.paperResetAt) {
      this.st = this.freshState(now);
      this.save();
      log.info('paper account was reset: risk bookkeeping restarted');
      return;
    }
    const eq = this.paper.equity();
    let changed = false;
    const dayStart = utcDayStart(now),
      weekStart = utcWeekStart(now);
    if (dayStart !== this.st.day.start) {
      if (this.st.day.tripped) log.info('daily kill switch reset (new UTC day)');
      this.st.day = {
        start: dayStart,
        startEquity: eq,
        tripped: false,
        trippedAt: null,
        trippedPnlPct: null,
      };
      changed = true;
    }
    if (weekStart !== this.st.week.start) {
      if (this.st.week.tripped) log.info('weekly kill switch reset (new week)');
      this.st.week = {
        start: weekStart,
        startEquity: eq,
        tripped: false,
        trippedAt: null,
        trippedPnlPct: null,
      };
      changed = true;
    }
    const c = this.cfg;
    if (c?.enabled) {
      const dayPnl = this.periodPnlPct(this.st.day, eq),
        weekPnl = this.periodPnlPct(this.st.week, eq);
      if (!this.st.day.tripped && c.maxDailyLossPct > 0 && dayPnl <= -c.maxDailyLossPct) {
        this.trip(this.st.day, 'daily', dayPnl, now);
        changed = true;
      }
      if (!this.st.week.tripped && c.maxWeeklyLossPct > 0 && weekPnl <= -c.maxWeeklyLossPct) {
        this.trip(this.st.week, 'weekly', weekPnl, now);
        changed = true;
      }
    }
    if (this.tickDrawdownLock(eq, now)) changed = true;
    if (changed) this.save();
  }

  /** Arm, ratchet or trip the drawdown lock (decision 369). Returns whether the stored state changed. */
  private tickDrawdownLock(eq: number, now: number): boolean {
    const limit = this.cfg?.enabled ? (this.cfg.drawdownLockPct ?? 0) : 0;
    const lock = this.st.drawdownLock;
    if (!(limit > 0)) {
      // Switching the lock off forgets its high, so switching it on again arms from that day's equity.
      if (!lock) return false;
      delete this.st.drawdownLock;
      return true;
    }
    if (!(eq > 0) || !Number.isFinite(eq)) return false;
    if (!lock) {
      this.st.drawdownLock = { peak: eq, anchoredAt: now, locked: null };
      log.info(`drawdown lock armed at equity ${eq.toFixed(2)}: locks ${limit}% below the high from here`);
      return true;
    }
    if (lock.locked) return false;
    if (eq > lock.peak) {
      lock.peak = eq;
      return true;
    }
    const drawdownPct = ((lock.peak - eq) / lock.peak) * 100;
    if (drawdownPct < limit) return false;
    lock.locked = { at: now, equity: eq, drawdownPct };
    this.db.run(
      'INSERT OR IGNORE INTO risk_halts(at,kind,period_start,reset_at,pnl_pct) VALUES(?,?,?,?,?)',
      now,
      'drawdown',
      lock.anchoredAt,
      this.st.paperResetAt ?? 0,
      -drawdownPct,
    );
    log.error(
      `DRAWDOWN LOCK: equity ${eq.toFixed(2)} is ${drawdownPct.toFixed(2)}% below its high of ${lock.peak.toFixed(2)} (limit ${limit}%) — no new entries until an operator unlocks`,
    );
    this.emit('kill', { which: 'drawdown', pnlPct: -drawdownPct, at: now });
    if (this.cfg.closeAllOnKill) {
      const n = this.paper.closeAll('risk-kill', now);
      log.warn(`requested closure of ${n} position(s) on drawdown lock`);
    }
    return true;
  }

  /** Operator unlock: entries may resume and the high restarts from the current equity. */
  unlockDrawdown(): { ok: true } | { ok: false; reason: string } {
    this.tick(this.now());
    const lock = this.st.drawdownLock;
    if (!lock?.locked) return { ok: false, reason: 'The drawdown lock is not active.' };
    const eq = this.paper.equity();
    this.st.drawdownLock = { peak: eq, anchoredAt: this.now(), locked: null };
    this.save();
    this.db.afterCommit(() =>
      log.warn(`drawdown lock cleared by operator; high restarts at equity ${eq.toFixed(2)}`),
    );
    return { ok: true };
  }

  private periodPnlPct(p: Period, equity: number): number {
    return p.startEquity > 0 ? ((equity - p.startEquity) / p.startEquity) * 100 : 0;
  }

  private trip(p: Period, which: 'daily' | 'weekly', pnlPct: number, now: number) {
    p.tripped = true;
    p.trippedAt = now;
    p.trippedPnlPct = pnlPct;
    this.db.run(
      'INSERT OR IGNORE INTO risk_halts(at,kind,period_start,reset_at,pnl_pct) VALUES(?,?,?,?,?)',
      now,
      which,
      p.start,
      this.st.paperResetAt ?? 0,
      pnlPct,
    );
    log.error(
      `KILL SWITCH: ${which} loss ${pnlPct.toFixed(2)}% reached the limit — no new entries until the ${which === 'daily' ? 'UTC day' : 'week'} rolls`,
    );
    this.emit('kill', { which, pnlPct, at: now });
    if (this.cfg.closeAllOnKill) {
      const n = this.paper.closeAll('risk-kill', now);
      log.warn(`requested closure of ${n} position(s) on ${which} kill switch`);
    }
  }

  private recoverClosedTrades() {
    for (const t of this.db.all<{
      id: number;
      entryAt: number;
      scannerId: string;
      pnl: number;
      exitAt: number;
    }>(
      `SELECT p.id,p.entry_at entryAt,p.scanner_id scannerId,p.realized_pnl-p.fees pnl,p.exit_at exitAt
       FROM positions p WHERE p.bt=0 AND p.status='closed' AND NOT EXISTS
       (SELECT 1 FROM risk_close_receipts r WHERE r.position_id=p.id AND r.entry_at=p.entry_at) ORDER BY p.exit_at,p.id`,
    ))
      this.onTradeClosed(t);
  }

  private onTradeClosed(t: {
    id?: number;
    entryAt?: number;
    scannerId: string;
    pnl: number;
    exitAt: number;
  }): void {
    if (!this.db.inTransaction) {
      const restore = this.checkpoint();
      try {
        return this.db.transaction(() => this.onTradeClosed(t));
      } catch (e) {
        restore();
        throw e;
      }
    }
    if (t.id != null && t.entryAt != null) {
      const r = this.db.run(
        'INSERT OR IGNORE INTO risk_close_receipts(position_id,entry_at) VALUES(?,?)',
        t.id,
        t.entryAt,
      );
      if (!r.changes) return;
    }
    const c = this.cfg;
    const s =
      this.st.scanners[t.scannerId] ??
      (this.st.scanners[t.scannerId] = { consecutive: 0, lastLossAt: null, cooldownUntil: null });
    const at = t.exitAt;
    if (t.pnl < 0) {
      s.consecutive++;
      s.lastLossAt = t.exitAt;
      if (c?.cooldownAfterLosses > 0 && s.consecutive >= c.cooldownAfterLosses) {
        s.cooldownUntil = at + c.cooldownMinutes * 60_000;
        log.warn(
          `${t.scannerId}: ${s.consecutive} consecutive losses → cooldown until ${new Date(s.cooldownUntil).toISOString()}`,
        );
      }
    } else if (t.pnl > 0) {
      s.consecutive = 0;
    }
    this.save();
    this.tick(Math.max(this.now(), at));
  }

  // ---- entry gate ----

  gate(req: RiskEntryRequest): { reject?: string; leverageMult: number } {
    this.recoverClosedTrades();
    const now = Math.max(this.now(), req.at);
    this.tick(now);
    const c = this.cfg;
    const reject = (reason: string) => {
      this.record(req, reason);
      return { reject: reason, leverageMult: 1 };
    };
    if (this.st.manualHalt) return reject(`manual halt (${this.st.manualHalt.reason})`);
    if (this.st.drawdownLock?.locked)
      return reject(
        `drawdown lock: equity fell ${this.st.drawdownLock.locked.drawdownPct.toFixed(1)}% from its high (limit ${c?.drawdownLockPct ?? 0}%); unlock by hand`,
      );
    if (
      this.paper.book === 0 &&
      this.cfgRef().runtimeProfile === 'eth-scalping' &&
      isEthScalpCell(req) &&
      this.ethEntryPauses.has(`${req.scannerId}:${req.tf}`)
    )
      return reject('scanner entries paused by operator');
    if (!c?.enabled) return { leverageMult: 1 };
    if (this.st.day.tripped)
      return reject(`daily loss limit ${c.maxDailyLossPct}% hit (${this.st.day.trippedPnlPct?.toFixed(2)}%)`);
    if (this.st.week.tripped)
      return reject(
        `weekly loss limit ${c.maxWeeklyLossPct}% hit (${this.st.week.trippedPnlPct?.toFixed(2)}%)`,
      );
    const open = this.paper.openPositions().filter((p) => p.id !== req.replacing),
      pending = this.paper.pendingEntries();
    const total = open.length + pending.length;
    if (c.maxPositionsTotal > 0 && total >= c.maxPositionsTotal)
      return reject(`max positions ${c.maxPositionsTotal} reached`);
    const bySymbol =
      open.filter((p) => p.symbol === req.symbol).length +
      pending.filter((p) => p.symbol === req.symbol).length;
    if (c.maxPositionsPerSymbol > 0 && bySymbol >= c.maxPositionsPerSymbol)
      return reject(`max ${c.maxPositionsPerSymbol} positions on ${req.symbol}`);
    const byScanner =
      open.filter((p) => p.scannerId === req.scannerId).length +
      pending.filter((p) => p.scannerId === req.scannerId).length;
    if (byScanner >= c.perScannerMaxPositions)
      return reject(`scanner at its ${c.perScannerMaxPositions}-position budget`);
    if (c.perScannerDailyLossPct > 0) {
      const lossPct = (this.scannerDayPnl(req.scannerId) / (this.st.day.startEquity || 1)) * 100;
      if (lossPct <= -c.perScannerDailyLossPct)
        return reject(`scanner daily loss ${lossPct.toFixed(2)}% ≤ -${c.perScannerDailyLossPct}%`);
    }
    const s = this.st.scanners[req.scannerId];
    if (s?.cooldownUntil && now < s.cooldownUntil)
      return reject(
        `cooldown after ${s.consecutive} losses until ${new Date(s.cooldownUntil).toISOString().slice(11, 16)}Z`,
      );
    // A stop belongs to the market: all scanners and directions share the pair cooldown.
    const stopCd = c.reentryCooldownMinutes ?? 0;
    if (stopCd > 0) {
      const last = recentPairStop(this.paper.closedPositions(), req.symbol, now, stopCd);
      if (last)
        return reject(
          `re-entry cooldown: ${req.symbol} stopped by ${last.scannerId} ${Math.round((now - last.exitAt!) / 60_000)} min ago (all scanners wait ${stopCd} min)`,
        );
    }
    const burst = c.burstWindowSec ?? 0;
    if (burst > 0) {
      const cut = now - burst * 1000;
      const recent = [
        ...this.paper
          .openPositions()
          .filter((p) => p.side === req.side)
          .map((p) => p.openedAt ?? p.entryAt),
        ...this.paper
          .pendingEntries()
          .filter((p) => p.side === req.side)
          .map((p) => p.at),
      ].filter((t) => t >= cut);
      if (recent.length)
        return reject(`burst: a ${req.side} entry was already taken in the last ${burst}s; one at a time`);
    }
    const mv = this.deps.marketGate?.verdict(req.symbol);
    if (mv && !mv.allowed) return reject(`market: ${mv.reasons.join('; ')}`);
    const skipAtrAndChop =
      req.skipAtrAndChop &&
      ethScannerPaperFor(this.cfgRef(), req, this.paper.book)?.skipAtrAndChop === true &&
      !!willyContract(req.scannerId);
    const rules =
      skipAtrAndChop && c.regime
        ? { ...c.regime, minAtrPct: 0, minAtrPctByScanner: undefined, minEr: 0 }
        : c.regime;
    const bars =
      (rules?.minEr ?? 0) > 0 && this.candles
        ? this.candles.get(req.symbol, req.tf, { limit: 40, closedOnly: true })
        : [];
    const regime = regimeRefusal(rules, req.scannerId, req, bars);
    if (regime) return reject(regime);
    return { leverageMult: this.leverageMult() };
  }

  /** Multiplier from `ddScale` for the current drawdown (largest ddPct ≤ drawdown wins; 1 when none). */
  leverageMult(): number {
    const c = this.cfg;
    if (!c?.enabled || !Array.isArray(c.ddScale) || !c.ddScale.length) return 1;
    const dd = this.sizingDrawdownPct();
    if (this.ddFrom() === 'capital' && !(dd > 0)) return 1; // at or above the starting capital: full size
    let mult = 1,
      best = -1;
    for (const d of c.ddScale)
      if (dd >= d.ddPct && d.ddPct > best) {
        best = d.ddPct;
        mult = d.leverageMult;
      }
    return mult;
  }

  ddFrom(): 'capital' | 'peak' {
    return this.cfg?.ddFrom === 'peak' ? 'peak' : 'capital';
  }

  /** Decision 188: the drawdown the size rule reads — the loss below the starting capital, or the drawdown from the peak. */
  sizingDrawdownPct(): number {
    if (this.ddFrom() === 'peak') return this.drawdownPct();
    const start = this.paper.initialEquity,
      eq = this.paper.equity();
    return start > 0 ? Math.max(0, ((start - eq) / start) * 100) : 0;
  }

  /** Highest equity since the last paper reset; the paper engine keeps it, so the Overview, this page and the ops monitor read one number. */
  peakEquity(): number {
    return this.paper.peakEquity();
  }

  drawdownPct(): number {
    return this.paper.drawdownPct();
  }

  exposureCheck(req: {
    symbol: string;
    side: Side;
    tf: string;
    notional: number;
    replacing?: number;
  }): string | null {
    const c = this.cfg;
    if (!c?.enabled || !(c.maxBetaExposurePct > 0)) return null;
    const x = this.exposure(
      req.tf,
      { symbol: req.symbol, side: req.side, notional: req.notional },
      req.replacing,
    );
    const cap = c.maxBetaExposurePct;
    if (Math.abs(x.netBetaPct) > cap) {
      const reason = `beta exposure ${x.netBetaPct.toFixed(0)}% of equity would exceed ±${cap}% (corr ${req.symbol}/BTCUSD ${x.candidateCorr?.toFixed(2) ?? 'n/a'})`;
      this.record({ scannerId: '', symbol: req.symbol, side: req.side, at: this.now() }, reason);
      return reason;
    }
    return null;
  }

  /** BTC-beta exposure: Σ side × notional × corr(symbol, BTCUSD) over open positions (+ an optional candidate), as % of equity. */
  exposure(tf: string, candidate?: { symbol: string; side: Side; notional: number }, exclude?: number) {
    const eq = this.paper.equity() || 1;
    const corrCache = new Map<string, number | null>();
    const corrOf = (symbol: string): number | null => {
      if (symbol === 'BTCUSD') return 1;
      if (corrCache.has(symbol)) return corrCache.get(symbol)!;
      let corr: number | null = null;
      if (this.candles) {
        const n = this.cfg.corrBars || 20;
        const a = this.candles.get(symbol, tf, { closedOnly: true, limit: n + 1 });
        const b = this.candles.get('BTCUSD', tf, { closedOnly: true, limit: n + 1 });
        corr = a.length && b.length ? returnCorrelation(a, b, n) : null;
      }
      corrCache.set(symbol, corr);
      return corr;
    };
    const rows: Array<{ symbol: string; side: Side; notional: number; corr: number | null; beta: number }> =
      [];
    let net = 0,
      netBeta = 0;
    const add = (symbol: string, side: Side, notional: number) => {
      const corr = corrOf(symbol);
      const sign = side === 'long' ? 1 : -1;
      const beta = sign * notional * (corr ?? 1); // unknown correlation is treated as 1 (conservative)
      rows.push({ symbol, side, notional, corr, beta });
      net += sign * notional;
      netBeta += beta;
    };
    for (const p of this.paper.openPositions()) if (p.id !== exclude) add(p.symbol, p.side, notionalOf(p));
    for (const p of this.paper.pendingEntries())
      if (p.reservation && (exclude === undefined || p.replacingId !== exclude))
        add(p.symbol, p.side, p.reservation.notional);
    if (candidate) add(candidate.symbol, candidate.side, candidate.notional);
    return {
      netNotional: net,
      netBetaNotional: netBeta,
      netPct: (net / eq) * 100,
      netBetaPct: (netBeta / eq) * 100,
      rows,
      candidateCorr: candidate ? corrOf(candidate.symbol) : null,
    };
  }

  private scannerDayPnl(scannerId: string): number {
    const start = this.st.day.start;
    let pnl = 0;
    for (const p of this.paper.closedPositions())
      if (p.scannerId === scannerId && (p.exitAt ?? 0) >= start) pnl += p.realizedPnl - p.fees;
    for (const p of this.paper.openPositions()) if (p.scannerId === scannerId) pnl += p.realizedPnl - p.fees;
    return pnl;
  }

  private record(req: { scannerId: string; symbol: string; side: Side; at: number }, reason: string) {
    this.rejections.push({
      at: req.at,
      scannerId: req.scannerId,
      symbol: req.symbol,
      side: req.side,
      reason,
    });
    if (this.rejections.length > 100) this.rejections.splice(0, this.rejections.length - 100);
    log.info(`REJECT ${req.side} ${req.symbol} [${req.scannerId}]: ${reason}`);
    this.emit('rejection', this.rejections.at(-1));
  }

  // ---- controls ----

  ethScannerEntriesPaused(scannerId: string, tf: string): boolean {
    return this.ethEntryPauses.has(`${scannerId}:${tf}`);
  }

  setEthScannerEntriesPaused(scannerId: string, tf: string, paused: boolean): void {
    const next = new Set(this.ethEntryPauses);
    const key = `${scannerId}:${tf}`;
    if (paused) next.add(key);
    else next.delete(key);
    this.db.kvSet(ETH_ENTRY_PAUSES_KEY, [...next]);
    this.ethEntryPauses = next;
  }

  /** Manual halt: no new entries until resumed. Optionally flattens the paper account. */
  kill(reason = 'manual', closeAll = false): void {
    this.st.manualHalt = { at: this.now(), reason };
    this.save();
    this.db.afterCommit(() => log.error(`MANUAL HALT: ${reason}`));
    this.emit('kill', { which: 'manual', reason, at: this.st.manualHalt.at });
    if (closeAll) {
      const n = this.paper.closeAll('risk-kill', this.now());
      log.warn(`requested closure of ${n} position(s) on manual halt`);
    }
  }

  /** Clear only an operator pause. Never rebase loss windows or clear cooldowns. */
  resumeManual(): { ok: true } | { ok: false; reason: string } {
    this.tick(this.now());
    if (this.st.day.tripped || this.st.week.tripped)
      return {
        ok: false,
        reason: 'Entries remain paused: the daily or weekly loss limit is active.',
      };
    if (this.st.drawdownLock?.locked)
      return {
        ok: false,
        reason: 'Entries remain paused: the drawdown lock is active. Unlock it on Operations.',
      };
    if (this.st.manualHalt) {
      this.st.manualHalt = null;
      this.save();
      this.db.afterCommit(() => log.info('manual entry pause cleared; risk windows preserved'));
    }
    return { ok: true };
  }

  /** Clear the manual halt, tripped kill switches and cooldowns; restart the period windows from the current equity. */
  reset(): void {
    this.st = this.freshState(this.now());
    this.save();
    this.rejections = [];
    log.warn('risk state reset');
  }

  refreshReadModel(): void {
    if (!this.db.readOnly) throw Error('read model requires a read-only journal');
    this.st = this.db.kvGet<RiskState>(KV_KEY) ?? this.st;
  }

  state() {
    const now = this.now();
    if (!this.db.readOnly) this.tick(now);
    const eq = this.paper.equity();
    const c = this.cfg;
    const period = (p: Period, limitPct: number) => ({
      start: p.start,
      startEquity: p.startEquity,
      pnl: eq - p.startEquity,
      pnlPct: this.periodPnlPct(p, eq),
      limitPct,
      tripped: p.tripped,
      trippedAt: p.trippedAt,
    });
    const open = this.paper.openPositions(),
      pending = this.paper.pendingEntries();
    const count = (key: 'symbol' | 'scannerId') => {
      const o: Record<string, number> = {};
      for (const p of open) o[p[key]] = (o[p[key]] ?? 0) + 1;
      for (const p of pending) o[p[key]] = (o[p[key]] ?? 0) + 1;
      return o;
    };
    const cfg = this.cfgRef();
    const tf = cfg.timeframes?.[0] ?? '15m';
    const cooldownMinutes = c?.reentryCooldownMinutes ?? 0;
    const ethStop =
      cfg.runtimeProfile === 'eth-scalping' && c?.enabled && cooldownMinutes > 0
        ? recentPairStop(this.paper.closedPositions(), 'ETHUSD', now, cooldownMinutes)
        : undefined;
    const lock = this.st.drawdownLock;
    const halted =
      Boolean(this.st.manualHalt) || this.st.day.tripped || this.st.week.tripped || Boolean(lock?.locked);
    return {
      at: now,
      enabled: Boolean(c?.enabled),
      halted,
      haltReason: this.st.manualHalt
        ? `manual: ${this.st.manualHalt.reason}`
        : this.st.day.tripped
          ? 'daily loss limit'
          : this.st.week.tripped
            ? 'weekly loss limit'
            : lock?.locked
              ? 'drawdown lock'
              : null,
      manualHalt: this.st.manualHalt,
      drawdownLock: lock
        ? {
            limitPct: c?.drawdownLockPct ?? 0,
            peak: lock.peak,
            anchoredAt: lock.anchoredAt,
            drawdownPct: lock.peak > 0 ? Math.max(0, ((lock.peak - eq) / lock.peak) * 100) : 0,
            locked: lock.locked,
          }
        : null,
      ...(ethStop?.exitAt != null
        ? {
            ethCooldown: {
              until: ethStop.exitAt + cooldownMinutes * 60_000,
              positionId: ethStop.id,
              scannerName: ethStop.scannerName,
            },
          }
        : {}),
      equity: eq,
      peakEquity: this.peakEquity(),
      drawdownPct: this.drawdownPct(),
      leverageMult: this.leverageMult(),
      sizing: {
        from: this.ddFrom(),
        drawdownPct: this.sizingDrawdownPct(),
        startEquity: this.paper.initialEquity,
      },
      day: period(this.st.day, c?.maxDailyLossPct ?? 0),
      week: period(this.st.week, c?.maxWeeklyLossPct ?? 0),
      positions: {
        open: open.length,
        pending: pending.length,
        max: c?.maxPositionsTotal > 0 ? c.maxPositionsTotal : null,
        bySymbol: count('symbol'),
        byScanner: count('scannerId'),
        maxPerSymbol: c?.maxPositionsPerSymbol > 0 ? c.maxPositionsPerSymbol : null,
        maxPerScanner: c?.perScannerMaxPositions ?? null,
      },
      scanners: Object.fromEntries(
        Object.entries(this.st.scanners).map(([id, s]) => [
          id,
          {
            ...s,
            dayPnl: this.scannerDayPnl(id),
            inCooldown: Boolean(s.cooldownUntil && now < s.cooldownUntil),
          },
        ]),
      ),
      exposure: { tf, ...this.exposure(tf), limitPct: c?.maxBetaExposurePct ?? 0 },
      regime: c?.regime ?? null,
      config: c,
      rejections: this.rejections.slice(-50).reverse(),
    };
  }
}
