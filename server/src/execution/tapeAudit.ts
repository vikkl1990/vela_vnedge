/**
 * Decision 187: the paper fills against the tape. Every fill either book makes is set beside the real prints Delta's
 * `all_trades` channel carried at that moment, without placing an order:
 *
 *  - a stop (`sl`, `trail`, `be`): where a stop-market order would have filled — the volume-weighted price of the prints
 *    in the 3 s after the first print through the stop level (looking back 3 s, since the paper reads minute updates);
 *  - a market fill (entries, reversals, script and manual exits): the volume-weighted price of the prints in the 3 s
 *    after the fill;
 *  - a resting limit (decision 185): from placement to fill or lapse, the volume traded at the limit's own price before
 *    the first print through it — the queue a real order at the back would have had to wait behind — and whether price
 *    ever went through.
 *
 * Slippage is signed so that positive is worse than paper: in basis points of price and in R of the trade's own stop.
 */
import type { ExitBook } from '../paper/exitExecution.ts';
import type { Db } from '../db.ts';
import type { PaperEngine } from '../paper/engine.ts';
import type { WsTrade } from '../delta/ws.ts';
import { logger } from '../log.ts';

const log = logger.scoped('tape-audit');
// thin alts on Delta India often go minutes without a trade (STRK, PEPE: a median 13–21 s between prints, gaps up to
// 7 min), so a fill waits up to 2 min for its first print; a price that late is drift, not slippage, and stays out of the averages
const BEFORE_MS = 3000,
  AFTER_MS = 3000,
  GRACE_MS = 120_000,
  KEEP_MS = 15_000,
  LATE_MS = 10_000;
const STOP_REASONS = new Set(['sl', 'trail', 'be']);

type Print = { t: number; p: number; q: number };
type Fill = {
  at: number;
  positionId: number;
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  price: number;
  reason: string;
};
type Open = {
  execution?: Record<string, unknown>;
  book: number;
  fill: Fill;
  kind: string;
  level: number;
  riskUnit: number | null;
  tf: string;
  due: number;
  giveUpAt: number;
};
type Limit = {
  book: number;
  id: number;
  symbol: string;
  tf: string;
  side: 'long' | 'short';
  price: number;
  since: number;
  expiresAt: number | null;
  dueAt?: number;
  firstEligibleThrough?: { print: WsTrade; depth: ExitBook | null };
  tick: number;
  volAt: number;
  volBeforeThrough: number | null;
  throughAt: number | null;
  touchAt: number | null;
  dirty?: boolean;
  recovered?: boolean;
};
type PendingLike = {
  id: number;
  symbol: string;
  tf: string;
  side: 'long' | 'short';
  at: number;
  dueAt?: number;
  market: { tickSize: number };
  limit?: { price: number; expiresAt: number };
};

export interface TapeAuditSummary {
  since: number | null;
  fills: Array<{
    book: string;
    kind: string;
    n: number;
    noPrints: number;
    late: number;
    unobserved: number;
    medianBps: number | null;
    meanBps: number | null;
    p90Bps: number | null;
    meanR: number | null;
  }>;
  limits: Array<{
    book: string;
    n: number;
    filled: number;
    touched: number;
    through: number;
    medianVolBeforeThrough: number | null;
  }>;
  recent: Array<Record<string, unknown>>;
}

export class TapeAudit {
  private observedBook?: (symbol: string, at: number) => ExitBook | null;
  private prints = new Map<string, Print[]>();
  /** The first print this process saw per symbol: a stop whose cross came before it was never watched. */
  private firstSeen = new Map<string, number>();
  private open: Open[] = [];
  private limits = new Map<string, Limit>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private db: Db;
  private books: Array<{ engine: PaperEngine; book: number }>;

  constructor(
    db: Db,
    books: Array<{ engine: PaperEngine; book: number }>,
    observedBook?: (symbol: string, at: number) => ExitBook | null,
  ) {
    this.observedBook = observedBook;
    this.db = db;
    this.books = books;
    db.run(`CREATE TABLE IF NOT EXISTS tape_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, book INTEGER NOT NULL, position_id INTEGER, symbol TEXT NOT NULL, tf TEXT,
      kind TEXT NOT NULL, side TEXT, paper_price REAL, tape_price REAL, first_print REAL, worst_print REAL, prints INTEGER,
      risk_unit REAL, slip_bps REAL, slip_r REAL, extra TEXT)`);
    db.run('CREATE INDEX IF NOT EXISTS idx_tape_audit_at ON tape_audit(at DESC)');
    // decision 190: each resting limit's life, written as it happens, so a restart resumes it instead of losing it
    db.run(`CREATE TABLE IF NOT EXISTS limit_lifecycle (
      book INTEGER NOT NULL, position_id INTEGER NOT NULL, symbol TEXT NOT NULL, tf TEXT, side TEXT, price REAL, tick REAL,
      placed_at INTEGER, expires_at INTEGER, touched_at INTEGER, through_at INTEGER, vol_at REAL, vol_before_through REAL,
      ended_at INTEGER, outcome TEXT, reason TEXT, restarts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (book, position_id))`);
    for (const r of db.all<any>('SELECT * FROM limit_lifecycle WHERE ended_at IS NULL')) {
      // prints during the downtime were not seen: the queue figures for this limit are a lower bound from here on
      this.limits.set(`${r.book}:${r.position_id}`, {
        book: r.book,
        id: r.position_id,
        symbol: r.symbol,
        tf: r.tf,
        side: r.side,
        price: r.price,
        since: r.placed_at,
        expiresAt: r.expires_at,
        tick: r.tick ?? 0,
        volAt: r.vol_at ?? 0,
        volBeforeThrough: r.vol_before_through ?? null,
        throughAt: r.through_at ?? null,
        touchAt: r.touched_at ?? null,
        recovered: true,
      });
      db.run(
        'UPDATE limit_lifecycle SET restarts = restarts + 1 WHERE book=? AND position_id=?',
        r.book,
        r.position_id,
      );
    }
    for (const { engine, book } of books) {
      engine.on('order', (o: Fill) => this.onFill(book, engine, o));
      engine.on('pending', (ev: { type: string; entry?: PendingLike; id?: number; reason?: string }) => {
        try {
          if (ev.type === 'placed' && ev.entry?.limit) this.track(book, ev.entry);
          else if (ev.type === 'cancelled' && ev.id !== undefined) {
            const key = `${book}:${ev.id}`,
              L = this.limits.get(key);
            if (L) {
              this.finishLimit(L, 'cancelled', Date.now(), ev.reason ?? null);
              this.limits.delete(key);
            }
          }
        } catch (e: any) {
          log.warn(`limit event not audited: ${e?.message ?? e}`);
        }
      });
    }
  }

  private track(book: number, pe: PendingLike) {
    const key = `${book}:${pe.id}`;
    if (this.limits.has(key) || !pe.limit) return;
    const L: Limit = {
      book,
      id: pe.id,
      symbol: pe.symbol,
      tf: pe.tf,
      side: pe.side,
      price: pe.limit.price,
      since: pe.at,
      dueAt: pe.dueAt,
      expiresAt: pe.limit.expiresAt ?? null,
      tick: pe.market.tickSize || 0,
      volAt: 0,
      volBeforeThrough: null,
      throughAt: null,
      touchAt: null,
    };
    this.limits.set(key, L);
    this.db.run(
      'INSERT OR IGNORE INTO limit_lifecycle(book, position_id, symbol, tf, side, price, tick, placed_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?)',
      book,
      pe.id,
      pe.symbol,
      pe.tf,
      pe.side,
      L.price,
      L.tick,
      pe.at,
      L.expiresAt,
    );
  }

  start() {
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref?.();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One print from the tape. */
  onTrade(t: WsTrade) {
    if (!(t.price > 0)) return;
    const arr = this.prints.get(t.symbol) ?? [];
    if (!this.firstSeen.has(t.symbol)) this.firstSeen.set(t.symbol, t.timeMs);
    arr.push({ t: t.timeMs, p: t.price, q: t.qty });
    const cut = t.timeMs - KEEP_MS - GRACE_MS;
    while (arr.length && arr[0].t < cut) arr.shift();
    this.prints.set(t.symbol, arr);
    for (const L of this.limits.values()) {
      if (L.symbol !== t.symbol || t.timeMs < L.since) continue;
      const at = Math.abs(t.price - L.price) <= L.tick / 2;
      const through = L.side === 'long' ? t.price < L.price - L.tick / 2 : t.price > L.price + L.tick / 2;
      if (
        through &&
        L.book === 0 &&
        !L.firstEligibleThrough &&
        !L.recovered &&
        L.dueAt !== undefined &&
        t.timeMs >= L.dueAt &&
        L.expiresAt !== null &&
        t.timeKnown !== false &&
        Number.isSafeInteger(t.qty) &&
        t.qty > 0 &&
        t.receivedAt !== undefined &&
        t.receivedAt >= t.timeMs &&
        t.receivedAt - t.timeMs <= 1000 &&
        t.receivedAt < L.expiresAt &&
        this.observedBook
      ) {
        // The paper candle still owns its fill. This print is independent corroboration only.
        try {
          L.firstEligibleThrough = { print: { ...t }, depth: this.observedBook(t.symbol, t.receivedAt) };
        } catch {
          L.firstEligibleThrough = { print: { ...t }, depth: null };
        }
      }
      if (at && L.throughAt === null) {
        L.volAt += t.qty;
        L.touchAt ??= t.timeMs;
        L.dirty = true;
      }
      if (through && L.throughAt === null) {
        L.throughAt = t.timeMs;
        L.volBeforeThrough = L.volAt;
        L.dirty = true;
      }
    }
  }

  private onFill(book: number, engine: PaperEngine, o: Fill) {
    try {
      const pos = engine.position(o.positionId);
      const riskUnit = pos && pos.slOriginal != null ? Math.abs(pos.entryPrice - pos.slOriginal) : null;
      const key = `${book}:${o.positionId}`;
      const lim = this.limits.get(key);
      if (o.reason === 'entry' && lim) {
        this.finishLimit(lim, 'filled', o.at, null, o);
        this.limits.delete(key);
        return; // a maker fill at its own price: the queue is the question, recorded with the limit
      }
      // The first maker partial finishes the limit's placement audit. Later partials
      // (including after restart) still have passive fills, not market executions.
      // Their exact print/depth/quantity receipts live in paper_maker_reports.
      if (o.reason === 'entry') {
        const order = this.db.get<{ price_source: string | null }>(
          "SELECT price_source FROM orders WHERE position_id=? AND bt=? AND at=? AND side=? AND qty=? AND price=? AND reason='entry' ORDER BY id DESC LIMIT 1",
          o.positionId,
          book,
          o.at,
          o.side,
          o.qty,
          o.price,
        );
        if (order?.price_source?.startsWith('limit-')) return;
      }
      // decision 201: funding is a cash adjustment, not an order — nothing on the tape to compare it with
      if (o.reason === 'funding') return;
      const executionState = engine.exitExecution?.state(o.positionId);
      const report =
        executionState && o.reason !== 'entry'
          ? this.db.get<any>(
              'SELECT i.id,i.trigger_at,i.ready_at,r.at FROM paper_exit_reports r JOIN paper_exit_intents i ON i.id=r.intent_id WHERE i.position_id=? AND r.at=? ORDER BY r.id DESC LIMIT 1',
              o.positionId,
              o.at,
            )
          : undefined;
      const kind = report
        ? `depth exit (${o.reason})`
        : o.reason === 'entry'
          ? 'market entry'
          : STOP_REASONS.has(o.reason)
            ? `stop (${o.reason})`
            : /^tp\d$/.test(o.reason)
              ? 'target'
              : `market exit (${o.reason})`;
      if (kind === 'target') return; // a resting take-profit fills at its level or not at all; nothing to compare
      this.open.push({
        execution: report
          ? {
              model: executionState!.version,
              intentId: report.id,
              triggerAt: report.trigger_at,
              readyAt: report.ready_at,
              benchmark: 'public prints after observed depth fill; not executable proof',
            }
          : undefined,
        book,
        fill: o,
        kind,
        level: o.price,
        riskUnit,
        tf: pos?.tf ?? '',
        due: o.at + AFTER_MS + 500,
        giveUpAt: o.at + GRACE_MS,
      });
    } catch (e: any) {
      log.warn(`fill not audited: ${e?.message ?? e}`);
    }
  }

  private tick(now = Date.now()) {
    // the books' resting limits: start tracking new ones, close the ones that went away without a fill
    const seen = new Set<string>();
    for (const { engine, book } of this.books) {
      for (const pe of engine.pendingEntries()) {
        if (!pe.limit) continue;
        const key = `${book}:${pe.id}`;
        seen.add(key);
        if (!this.limits.has(key)) this.track(book, pe); // a safety net: placement events register limits as they happen
      }
    }
    for (const [key, L] of this.limits) {
      if (!seen.has(key)) {
        this.finishLimit(L, 'gone', now, 'no longer resting; no fill or cancel event was seen');
        this.limits.delete(key);
        continue;
      }
      if (L.dirty) {
        L.dirty = false;
        this.db.run(
          'UPDATE limit_lifecycle SET touched_at=?, through_at=?, vol_at=?, vol_before_through=? WHERE book=? AND position_id=?',
          L.touchAt,
          L.throughAt,
          L.volAt,
          L.volBeforeThrough,
          L.book,
          L.id,
        );
      }
    }
    // fills whose window has passed
    const keep: Open[] = [];
    for (const o of this.open) {
      if (now < o.due) {
        keep.push(o);
        continue;
      }
      // one write per fill: priced if prints have come, recorded as print-less once the grace is out, else retried
      if (!this.finishFill(o, now >= o.giveUpAt)) keep.push(o);
    }
    this.open = keep;
  }

  /** Price the fill against the tape. Returns false while no print has arrived yet (and the grace has not run out). */
  private finishFill(o: Open, final = false): boolean {
    const f = o.fill,
      arr = this.prints.get(f.symbol) ?? [];
    const sell = f.side === 'sell';
    let from = f.at;
    if (o.kind.startsWith('stop')) {
      // the first print through the stop level, looking back over the minute update that triggered the paper
      const trig = arr.find((x) => x.t >= f.at - BEFORE_MS && (sell ? x.p <= o.level : x.p >= o.level));
      if (trig) from = trig.t;
    }
    const win = arr.filter((x) => x.t >= from && x.t <= from + AFTER_MS);
    const after = win.length ? win : arr.filter((x) => x.t >= from).slice(0, 5);
    if (!after.length) {
      if (!final) return false;
      this.insert(o, null, null, null, 0, { note: 'no print within 2 min' });
      return true;
    }
    const vol = after.reduce((a, x) => a + x.q, 0) || after.length;
    const vwap = after.reduce((a, x) => a + x.p * (x.q || 1), 0) / vol;
    const worst = sell ? Math.min(...after.map((x) => x.p)) : Math.max(...after.map((x) => x.p));
    const lateSec = win.length ? 0 : Math.round((after[0].t - from) / 1000);
    // decision 194: a stop the paper fills on catching up after a restart crossed while nobody watched; a resting exchange
    // stop would have filled back then, so today's prints say nothing about its slippage — kept, out of the averages
    const seen = this.firstSeen.get(f.symbol);
    if (o.kind.startsWith('stop') && (seen === undefined || seen > f.at - BEFORE_MS)) {
      this.insert(o, vwap, after[0].p, worst, after.length, {
        note: 'the stop was crossed before the audit was watching (a restart)',
        unobserved: true,
      });
      return true;
    }
    this.insert(
      o,
      vwap,
      after[0].p,
      worst,
      after.length,
      win.length ? undefined : { note: `first print ${lateSec} s after`, lateSec },
    );
    return true;
  }

  private insert(
    o: Open,
    tape: number | null,
    first: number | null,
    worst: number | null,
    prints: number,
    extra?: Record<string, unknown>,
  ) {
    extra = o.execution ? { ...extra, execution: o.execution } : extra;
    const f = o.fill,
      sell = f.side === 'sell';
    const diff = tape === null ? null : sell ? f.price - tape : tape - f.price; // positive: the tape was worse than paper
    const bps = diff === null ? null : (diff / f.price) * 1e4;
    const r = diff === null || !o.riskUnit ? null : diff / o.riskUnit;
    try {
      this.db.run(
        'INSERT INTO tape_audit(at, book, position_id, symbol, tf, kind, side, paper_price, tape_price, first_print, worst_print, prints, risk_unit, slip_bps, slip_r, extra) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        f.at,
        o.book,
        f.positionId,
        f.symbol,
        o.tf,
        o.kind,
        f.side,
        f.price,
        tape,
        first,
        worst,
        prints,
        o.riskUnit,
        bps,
        r,
        extra ? JSON.stringify(extra) : null,
      );
    } catch (e: any) {
      log.warn(`tape audit row not written: ${e?.message ?? e}`);
    }
  }

  private finishLimit(
    L: Limit,
    outcome: 'filled' | 'cancelled' | 'gone',
    at: number,
    reason: string | null,
    fill?: Fill,
  ) {
    const filled = outcome === 'filled';
    let makerDecision;
    if (fill && L.book === 0 && this.observedBook) {
      const observedAt = Date.now();
      let depth = null;
      // Never fetch a later book or use the candle time as its observation time.
      try {
        if (observedAt >= fill.at && observedAt - fill.at <= 1000)
          depth = this.observedBook(fill.symbol, fill.at);
      } catch {
        /* unavailable evidence cannot affect an order */
      }
      makerDecision = { at: fill.at, observedAt, qty: fill.qty, price: fill.price, depth };
    }
    try {
      this.db.run(
        'UPDATE limit_lifecycle SET touched_at=?, through_at=?, vol_at=?, vol_before_through=?, ended_at=?, outcome=?, reason=? WHERE book=? AND position_id=?',
        L.touchAt,
        L.throughAt,
        L.volAt,
        L.volBeforeThrough,
        at,
        outcome,
        reason,
        L.book,
        L.id,
      );
      this.db.run(
        'INSERT INTO tape_audit(at, book, position_id, symbol, tf, kind, side, paper_price, tape_price, first_print, worst_print, prints, risk_unit, slip_bps, slip_r, extra) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        at,
        L.book,
        L.id,
        L.symbol,
        L.tf,
        'resting limit',
        L.side === 'long' ? 'buy' : 'sell',
        L.price,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        JSON.stringify({
          filled,
          ...(makerDecision ? { makerDecision } : {}),
          outcome,
          reason,
          ...(L.firstEligibleThrough ? { firstEligibleThrough: L.firstEligibleThrough, dueAt: L.dueAt } : {}),
          touched: L.touchAt !== null,
          through: L.throughAt !== null,
          volAtLimit: L.volAt,
          volBeforeThrough: L.volBeforeThrough,
          placedAt: L.since,
          expiresAt: L.expiresAt,
          touchedAt: L.touchAt,
          throughAt: L.throughAt,
          endedAt: at,
          restedMin: Math.round((at - L.since) / 60_000),
          touchToThroughSec:
            L.touchAt !== null && L.throughAt !== null ? Math.round((L.throughAt - L.touchAt) / 1000) : null,
          ...(L.recovered ? { recovered: true } : {}),
        }),
      );
    } catch (e: any) {
      log.warn(`limit audit row not written: ${e?.message ?? e}`);
    }
  }

  summary(since = Date.now() - 14 * 86_400_000): TapeAuditSummary {
    // decision 201: rows written for funding before it was excluded are left out of every count
    const rows = this.db
      .all<any>(
        `SELECT t.*,
      CASE WHEN t.kind='market entry' AND EXISTS (
        SELECT 1 FROM orders o WHERE o.position_id=t.position_id AND o.bt=t.book AND o.at=t.at
        AND o.side=t.side AND o.price=t.paper_price AND o.reason='entry' AND o.price_source LIKE 'limit-%')
      AND NOT EXISTS (
        SELECT 1 FROM orders o WHERE o.position_id=t.position_id AND o.bt=t.book AND o.at=t.at
        AND o.side=t.side AND o.price=t.paper_price AND o.reason='entry' AND coalesce(o.price_source,'') NOT LIKE 'limit-%')
      THEN 1 ELSE 0 END AS maker_partial
      FROM tape_audit t WHERE t.at>=? AND t.kind!='market exit (funding)' ORDER BY t.at DESC`,
        since,
      )
      .map(({ maker_partial, ...r }) =>
        maker_partial
          ? {
              ...r,
              kind: 'resting maker partial',
              tape_price: null,
              first_print: null,
              worst_print: null,
              prints: null,
              slip_bps: null,
              slip_r: null,
              extra: JSON.stringify({
                originalKind: r.kind,
                correction:
                  'Recorded maker partial; market-print benchmark is inapplicable. Inspect its maker print/depth receipt.',
              }),
            }
          : r,
      );
    const bookName = (b: number) => (b === 0 ? 'account' : 'shadow');
    const q = (xs: number[], p: number) =>
      xs.length ? xs[Math.min(xs.length - 1, Math.floor(xs.length * p))] : null;
    const groups = new Map<string, any[]>();
    const lateOf = (r: any) => {
      try {
        return (r.extra ? JSON.parse(r.extra).lateSec : 0) ?? 0;
      } catch {
        return 0;
      }
    };
    const unobservedOf = (r: any) => {
      try {
        return Boolean(r.extra && JSON.parse(r.extra).unobserved);
      } catch {
        return false;
      }
    };
    for (const r of rows.filter((r) => r.kind !== 'resting limit' && r.kind !== 'resting maker partial')) {
      const k = `${r.book}|${r.kind}`;
      const g = groups.get(k) ?? [];
      g.push(r);
      groups.set(k, g);
    }
    const fills = [...groups]
      .map(([k, g0]) => {
        let g = g0;
        const [b, kind] = k.split('|');
        const late = g.filter((r) => r.slip_bps !== null && lateOf(r) * 1000 > LATE_MS).length;
        const unobserved = g.filter(unobservedOf).length;
        g = g.filter((r) => !(lateOf(r) * 1000 > LATE_MS) && !unobservedOf(r)); // the averages read only watched fills with prints within 10 s
        const bps = g
          .map((r) => r.slip_bps)
          .filter((x): x is number => typeof x === 'number')
          .sort((a, c) => a - c);
        const rs = g.map((r) => r.slip_r).filter((x): x is number => typeof x === 'number');
        return {
          book: bookName(Number(b)),
          kind,
          n: g.length + late + unobserved,
          noPrints: g.filter((r) => r.slip_bps === null).length,
          late,
          unobserved,
          medianBps: q(bps, 0.5),
          meanBps: bps.length ? bps.reduce((a, c) => a + c, 0) / bps.length : null,
          p90Bps: q(bps, 0.9),
          meanR: rs.length ? rs.reduce((a, c) => a + c, 0) / rs.length : null,
        };
      })
      .sort((a, c) => c.n - a.n);
    const limits = [0, 2]
      .map((b) => {
        const g = rows
          .filter((r) => r.kind === 'resting limit' && r.book === b)
          .map((r) => {
            try {
              return JSON.parse(r.extra ?? '{}');
            } catch {
              return {};
            }
          });
        const v = g
          .map((x) => x.volBeforeThrough)
          .filter((x): x is number => typeof x === 'number')
          .sort((a, c) => a - c);
        return {
          book: bookName(b),
          n: g.length,
          filled: g.filter((x) => x.filled).length,
          touched: g.filter((x) => x.touched).length,
          through: g.filter((x) => x.through).length,
          medianVolBeforeThrough: q(v, 0.5),
        };
      })
      .filter((x) => x.n > 0);
    return {
      since: rows.length ? rows[rows.length - 1].at : null,
      fills,
      limits,
      recent: rows.slice(0, 40).map((r) => ({ ...r, extra: r.extra ? JSON.parse(r.extra) : null })),
    };
  }
}
