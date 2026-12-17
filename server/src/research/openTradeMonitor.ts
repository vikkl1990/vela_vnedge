import { reconciledHypotheticalNet } from './advisoryAccounting.ts';
export { reconciledHypotheticalNet } from './advisoryAccounting.ts';
import { RETREAT_GUARD_PROFILE, RETREAT_GUARD_ALTERNATIVES } from './retreatGuardProfile.ts';
import { SCANNER_PROFIT_PROFILES } from './scannerProfitProfiles.ts';
import { createHash } from 'node:crypto';
import { ADVISORY_RETENTION_INDEXES } from '../execution/maintenanceIndexes.ts';
import type { Db } from '../db.ts';
import { TF_SECONDS, type PaperConfig } from '../config.ts';
import { fillExit, type Position } from '../paper/logic.ts';
import { priceExit, type ExitBook } from '../paper/exitExecution.ts';
import {
  ScannerEarlyExitStudy,
  SCANNER_EARLY_EXIT,
  SCANNER_EARLY_STRESS,
  earlyExitPosition,
} from './scannerEarlyExit.ts';
import { ShadowInvalidationStudy, ARIA_RULE, ARIA_STRESS_RULE } from './shadowInvalidation.ts';
import {
  IntrabarProtectionStudy,
  INTRABAR_RULE,
  INTRABAR_STRESS,
  EARLY_PROFIT_RULE,
  EARLY_PROFIT_STRESS,
} from './intrabarProtection.ts';
import type { IntrabarFlowSnapshot } from '../orderflow/intrabar.ts';

export const MONITOR_VERSION = 'recovery-observer-v1';
export const MONITOR_RULES = [
  {
    id: EARLY_PROFIT_RULE,
    name: 'Early net-profit retreat',
    description:
      'Shadow only: spread-aware protection below the 0.5R trail after sustained fresh depth pressure.',
  },
  {
    id: EARLY_PROFIT_STRESS,
    name: 'Early net-profit retreat stress',
    description: 'Same shadow trigger, configured delay +3 seconds and 5bps adverse execution.',
  },
  {
    id: INTRABAR_RULE,
    name: 'Intrabar flow profit protection',
    description:
      'Prospective ordinary shadow only: net giveback plus sustained adverse flow, price and fresh depth. No actual exits.',
  },
  {
    id: INTRABAR_STRESS,
    name: 'Intrabar flow protection stress',
    description: 'Same shadow trigger, configured latency +3 seconds and 5 bps adverse execution.',
  },
  {
    id: SCANNER_EARLY_EXIT,
    name: 'Scanner-specific half-stop study',
    description:
      'Prospective SuperTrend Cluster, AI Predictive Flow and SOL continuation-maker only; hypothetical exit at −0.5 price R. No actual exits.',
  },
  {
    id: SCANNER_EARLY_STRESS,
    name: 'Scanner-specific half-stop stress',
    description:
      'Same trigger, configured delay +3 seconds and 5 bps adverse execution. No promotion evidence.',
  },
  {
    id: 'drawdown-050-v1',
    name: '−0.5R control',
    description:
      'Observe an exit when price reaches −0.5R. This control failed historical validation; it is not a trading recommendation.',
  },
  {
    id: 'persistent-loss-v1',
    name: 'Persistent loss',
    description:
      'After one source-timeframe bar, two observations at least a minute apart below −0.35R, with peak below +0.1R. Experimental; never executes.',
  },
  {
    id: ARIA_RULE,
    name: 'ARIA confirmed signal-wick failure',
    description:
      'Prospective Elliott Wave ARIA 15m shadow only; confirmed on minute samples. Fresh depth after configured delay +1s; never closes the actual trade.',
  },
  {
    id: ARIA_STRESS_RULE,
    name: 'ARIA invalidation stress',
    description:
      'Same shadow trigger with configured delay +3s and 5 bps adverse execution. Excluded from promotion.',
  },
];
export interface WatchInput {
  position: Position;
  book: number;
  scope: string;
  config: PaperConfig;
  marketQty: number | null;
  exitPending: boolean;
}
export interface MarketObservation {
  symbol: string;
  at: number;
  price: number | null;
  priceAt: number | null;
  depth: ExitBook | null;
  depthAt: number | null;
  flow: {
    covered: boolean;
    imbalance: number | null;
    throughAt: number | null;
    availableAt: number | null;
    minutes: number;
  };
  funding?: unknown;
}
interface State {
  id: number;
  entryAt: number;
  book: number;
  scope: string;
  symbol: string;
  scanner: string;
  tf: string;
  side: string;
  firstAt: number;
  lastAt: number;
  peak: number;
  worst: number;
  r: number | null;
  complete: boolean;
  persistAt: number | null;
  seen: string[];
  state: string;
  reason: string;
  policyId: string | null;
  sourceHash: string | null;
  sim: number | null;
  lastSaved: number;
}
interface Trial {
  id: number;
  position_id: number;
  entry_at: number;
  book: number;
  scope: string;
  symbol: string;
  rule: string;
  trigger_at: number;
  ready_at: number;
  status: string;
  payload: string;
  market_qty: number;
  market_filled: number;
  net: number | null;
  actual_net: number | null;
  delta: number | null;
  error: string | null;
}
function ethRetreat(t: Trial) {
  return t.book === 0 && t.symbol === 'ETHUSD' && t.rule.startsWith('scanner-profit-retreat-guard');
}

interface TrialExecution {
  extraLatencyMs: number;
  maxWaitMs: number;
  slippageBps: number;
}
interface Payload {
  position: Position;
  config: PaperConfig;
  originalQty: number;
  fundingCount: number;
  execution?: TrialExecution;
  reports: Array<{
    at: number;
    price: number;
    qty: number;
    marketQty: number;
    grossFee: number;
    cashFee: number;
    discount: number;
    depth: ExitBook;
    consumedQty?: number;
  }>;
}
const key = (p: { id: number; entryAt: number }) => `${p.id}:${p.entryAt}`;
const net = (p: Position) => p.realizedPnl - p.fees;
/** Capable only of writing advisory_* tables. No engine, executor, config setter or entry-gate dependency. */
export class OpenTradeMonitor {
  readonly db: Db;
  private states = new Map<string, State>();
  private pending = new Map<number, Trial>();
  readonly invalidation: ShadowInvalidationStudy;
  readonly scannerExits: ScannerEarlyExitStudy;
  readonly intrabar: IntrabarProtectionStudy;
  readonly earlyProfit: IntrabarProtectionStudy;
  readonly scannerProfit: IntrabarProtectionStudy[];
  readonly retreatGuard: IntrabarProtectionStudy;
  private lastMaintenance = 0;
  private lastTick = 0;
  constructor(db: Db, now = Date.now()) {
    this.db = db;
    db.db
      .exec(`CREATE TABLE IF NOT EXISTS advisory_trade_states(position_id INTEGER NOT NULL,entry_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(position_id,entry_at));
   CREATE TABLE IF NOT EXISTS advisory_checkpoints(id INTEGER PRIMARY KEY,position_id INTEGER NOT NULL,entry_at INTEGER NOT NULL,book INTEGER NOT NULL,scope TEXT NOT NULL,symbol TEXT NOT NULL,checkpoint TEXT NOT NULL,at INTEGER NOT NULL,payload TEXT NOT NULL,promotion_eligible INTEGER NOT NULL DEFAULT 0 CHECK(promotion_eligible=0),UNIQUE(position_id,entry_at,checkpoint));
   CREATE INDEX IF NOT EXISTS advisory_checkpoint_at ON advisory_checkpoints(at);
   CREATE TABLE IF NOT EXISTS advisory_exits(id INTEGER PRIMARY KEY,position_id INTEGER NOT NULL,entry_at INTEGER NOT NULL,book INTEGER NOT NULL,scope TEXT NOT NULL,symbol TEXT NOT NULL,rule TEXT NOT NULL,trigger_at INTEGER NOT NULL,ready_at INTEGER NOT NULL,status TEXT NOT NULL,payload TEXT NOT NULL,market_qty INTEGER NOT NULL,market_filled INTEGER NOT NULL DEFAULT 0,net REAL,actual_net REAL,delta REAL,error TEXT,updated_at INTEGER NOT NULL,promotion_eligible INTEGER NOT NULL DEFAULT 0 CHECK(promotion_eligible=0),UNIQUE(position_id,entry_at,rule));
   CREATE INDEX IF NOT EXISTS advisory_exits_status ON advisory_exits(status,ready_at);
   CREATE INDEX IF NOT EXISTS advisory_exits_time ON advisory_exits(trigger_at);
   CREATE INDEX IF NOT EXISTS idx_maintenance_trial_state ON advisory_exits(status,actual_net,position_id,entry_at);
   CREATE TABLE IF NOT EXISTS advisory_exit_liquidity(scope TEXT NOT NULL,symbol TEXT NOT NULL,side TEXT NOT NULL,book_key TEXT NOT NULL,used INTEGER NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(scope,symbol,side,book_key));
   CREATE TABLE IF NOT EXISTS advisory_reconcile(position_id INTEGER NOT NULL,entry_at INTEGER NOT NULL,PRIMARY KEY(position_id,entry_at));
   CREATE TRIGGER IF NOT EXISTS advisory_closed_revision AFTER UPDATE OF fills,realized_pnl,fees,status ON positions
   WHEN NEW.status='closed' AND NEW.bt IN (0,2)
   BEGIN INSERT OR IGNORE INTO advisory_reconcile VALUES(NEW.id,NEW.entry_at); END;`);
    for (const sql of ADVISORY_RETENTION_INDEXES) db.db.exec(sql);
    for (const r of db.all<{ payload: string }>('SELECT payload FROM advisory_trade_states')) {
      const s: State = JSON.parse(r.payload);
      this.states.set(key(s), s);
    }
    for (const r of db.all<Trial>("SELECT * FROM advisory_exits WHERE status IN ('waiting','partial')"))
      this.pending.set(r.id, r);
    this.invalidation = new ShadowInvalidationStudy(db, now);
    this.scannerExits = new ScannerEarlyExitStudy(db, now);
    this.intrabar = new IntrabarProtectionStudy(db, now);
    this.earlyProfit = new IntrabarProtectionStudy(db, now, 'retreat');
    this.retreatGuard = new IntrabarProtectionStudy(db, now, 'retreat', RETREAT_GUARD_PROFILE);
    this.scannerProfit = [...SCANNER_PROFIT_PROFILES, ...RETREAT_GUARD_ALTERNATIVES].map(
      (p) => new IntrabarProtectionStudy(db, now, 'retreat', p),
    );
  }
  enrollIntrabar(input: WatchInput, now = Date.now()) {
    try {
      this.db.transaction(() => {
        for (const study of [this.intrabar, this.earlyProfit, this.retreatGuard, ...this.scannerProfit])
          study.enrollAtEntry(input, now);
      });
    } catch (e) {
      for (const study of [this.intrabar, this.earlyProfit, this.retreatGuard, ...this.scannerProfit])
        study.rollback(input.position);
      throw e;
    }
  }
  observeIntrabar(input: WatchInput, flow: IntrabarFlowSnapshot, book: ExitBook | null, now = Date.now()) {
    const studies = [this.intrabar, this.earlyProfit, this.retreatGuard, ...this.scannerProfit].filter((s) =>
      s.eligible(input, now),
    );
    if (!studies.length) return;
    const pendingBefore = new Map(this.pending),
      netR = estimateExit(input, book, now).netR;
    try {
      this.db.transaction(() => {
        for (const study of studies)
          if (study.observe(input, flow, book, netR, now)) {
            this.trigger(input, study.rule, now, { extraLatencyMs: 0, maxWaitMs: 30000, slippageBps: 0 });
            this.trigger(input, study.stressRule, now, {
              extraLatencyMs: 3000,
              maxWaitMs: 30000,
              slippageBps: 5,
            });
          }
      });
    } catch (error) {
      this.pending = pendingBefore;
      this.intrabar.rollback(input.position);
      this.earlyProfit.rollback(input.position);
      this.retreatGuard.rollback(input.position);
      for (const study of this.scannerProfit) study.rollback(input.position);
      throw error;
    }
  }
  observe(
    inputs: WatchInput[],
    markets: Map<string, MarketObservation>,
    setup: (p: Position) => unknown,
    now = Date.now(),
  ) {
    this.lastTick = now;
    const active = new Set(inputs.map((x) => key(x.position)));
    for (const input of inputs) {
      const p = input.position,
        m = markets.get(p.symbol),
        unit = Math.abs(p.entryPrice - (p.slOriginal ?? p.entryPrice));
      if (p.status !== 'open' || !(p.riskAmount > 0) || !(unit > 0)) continue;
      if (earlyExitPosition(p)) {
        const pendingBefore = new Map(this.pending);
        try {
          this.db.transaction(() => {
            if (
              this.scannerExits.observe(
                p,
                input.book,
                input.scope,
                m?.price ?? null,
                m?.priceAt ?? null,
                now,
                input.exitPending,
              )
            ) {
              this.trigger(input, SCANNER_EARLY_EXIT, now, {
                extraLatencyMs: 0,
                maxWaitMs: 30000,
                slippageBps: 0,
              });
              this.trigger(input, SCANNER_EARLY_STRESS, now, {
                extraLatencyMs: 3000,
                maxWaitMs: 30000,
                slippageBps: 5,
              });
            }
          });
        } catch (error) {
          this.pending = pendingBefore;
          throw error;
        }
      }
      if (
        this.invalidation.observe(
          p,
          input.book,
          input.scope,
          m?.price ?? null,
          m?.priceAt ?? null,
          now,
          input.exitPending,
        )
      ) {
        this.trigger(input, ARIA_RULE, now, { extraLatencyMs: 1000, maxWaitMs: 30000, slippageBps: 0 });
        this.trigger(input, ARIA_STRESS_RULE, now, {
          extraLatencyMs: 3000,
          maxWaitMs: 30000,
          slippageBps: 5,
        });
      }
      let s = this.states.get(key(p));
      if (!s) {
        s = {
          id: p.id,
          entryAt: p.entryAt,
          book: input.book,
          scope: input.scope,
          symbol: p.symbol,
          scanner: p.scannerName,
          tf: p.tf,
          side: p.side,
          firstAt: now,
          lastAt: now,
          peak: 0,
          worst: 0,
          r: null,
          complete: now - p.entryAt <= 10000,
          persistAt: null,
          seen: [],
          state: 'warming',
          reason: 'Awaiting a fresh observation',
          policyId: p.policy?.id ?? null,
          sourceHash: p.policy?.sourceHash ?? null,
          sim: p.policy?.sim ?? null,
          lastSaved: 0,
        };
        this.states.set(key(p), s);
      }
      const fresh =
        !!m && m.price !== null && m.priceAt !== null && m.priceAt <= now && now - m.priceAt <= 10000;
      if (now - s.lastAt > 15000) {
        s.complete = false;
        s.persistAt = null;
      }
      if (!fresh) {
        s.r = null;
        s.state = 'data-gap';
        s.reason = 'Fresh price unavailable; no hypothetical decision';
        s.persistAt = null;
        this.save(s, now);
        continue;
      }
      const r = ((m!.price! - p.entryPrice) * (p.side === 'long' ? 1 : -1)) / unit;
      s.peak = Math.max(s.peak, r);
      s.worst = Math.min(s.worst, r);
      s.r = r;
      s.lastAt = now;
      const protective = p.sl !== null && (p.side === 'long' ? m!.price! <= p.sl : m!.price! >= p.sl);
      s.state =
        input.exitPending || protective
          ? 'exit-pending'
          : r <= -0.5
            ? 'adverse'
            : r < 0
              ? 'pullback'
              : 'favorable';
      s.reason =
        input.exitPending || protective
          ? 'Protective exit has priority'
          : r < 0
            ? 'Observe recovery; no automatic close'
            : 'Trade remains above entry';
      const age = now - p.entryAt,
        bar = (TF_SECONDS[p.tf] ?? 900) * 1000;
      const persistent = age >= bar && r <= -0.35 && s.peak < 0.1 && s.complete;
      if (persistent) {
        s.persistAt ??= now;
      } else s.persistAt = null;
      const checkpoints = [
        ...[-0.25, -0.5, -0.75].filter((x) => r <= x).map((x) => `drawdown:${x}`),
        ...(age >= bar && r < 0 ? ['losing-after-bar'] : []),
      ];
      let changed = false;
      for (const cp of checkpoints)
        if (!s.seen.includes(cp)) {
          const payload = {
            version: MONITOR_VERSION,
            state: s,
            market: { ...m, depth: m!.depth ? compactBook(m!.depth) : null },
            setup: setup(p),
            entryFeatures: p.features ?? null,
            entryMlProbability: p.mlProb ?? null,
            exitNow: estimateExit(input, m!.depth, now),
          };
          this.db.run(
            'INSERT OR IGNORE INTO advisory_checkpoints(position_id,entry_at,book,scope,symbol,checkpoint,at,payload) VALUES(?,?,?,?,?,?,?,?)',
            p.id,
            p.entryAt,
            input.book,
            input.scope,
            p.symbol,
            cp,
            now,
            JSON.stringify(payload),
          );
          s.seen.push(cp);
          changed = true;
        }
      if (!input.exitPending && !protective && r > -1) {
        if (r <= -0.5) this.trigger(input, 'drawdown-050-v1', now);
        if (s.persistAt !== null && now - s.persistAt >= 60000)
          this.trigger(input, 'persistent-loss-v1', now);
      }
      this.save(s, now, changed);
    }
    // Closed states resolve from the immutable journal; never infer a close from a temporarily missing input.
    for (const [k, s] of this.states)
      if (!active.has(k)) {
        const p = this.db.get<{ status: string; entry_at: number }>(
          'SELECT status,entry_at FROM positions WHERE id=?',
          s.id,
        );
        if (!p || p.entry_at !== s.entryAt || p.status !== 'open') {
          this.states.delete(k);
          this.db.run(
            'DELETE FROM advisory_trade_states WHERE position_id=? AND entry_at=?',
            s.id,
            s.entryAt,
          );
        }
      }
    if (now - this.lastMaintenance > 60000) {
      this.resolve(now);
      this.lastMaintenance = now;
    }
  }
  private save(s: State, now: number, force = false) {
    if (!force && now - s.lastSaved < 60000) return;
    s.lastSaved = now;
    this.db.run(
      'INSERT INTO advisory_trade_states VALUES(?,?,?,?) ON CONFLICT(position_id,entry_at) DO UPDATE SET updated_at=excluded.updated_at,payload=excluded.payload',
      s.id,
      s.entryAt,
      now,
      JSON.stringify(s),
    );
  }
  private trigger(input: WatchInput, rule: string, now: number, execution?: TrialExecution) {
    const p = input.position;
    if (
      this.db.get(
        'SELECT id FROM advisory_exits WHERE position_id=? AND entry_at=? AND rule=?',
        p.id,
        p.entryAt,
        rule,
      )
    )
      return;
    const qty = input.marketQty;
    const copy = structuredClone(p);
    // Entry features and policy identity are already captured in checkpoints. Do not duplicate
    // large source/config snapshots in every partial-fill report.
    delete copy.policy;
    delete copy.executionPlan;
    delete copy.features;
    const payload: Payload = {
      position: copy,
      config: structuredClone(input.config),
      originalQty: p.qtyOpen,
      fundingCount: p.fills.filter((f) => f.reason === 'funding').length,
      reports: [],
      ...(execution ? { execution } : {}),
    };
    const valid = Number.isSafeInteger(qty) && qty! > 0;
    const x = this.db.run(
      'INSERT INTO advisory_exits(position_id,entry_at,book,scope,symbol,rule,trigger_at,ready_at,status,payload,market_qty,error,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
      p.id,
      p.entryAt,
      input.book,
      input.scope,
      p.symbol,
      rule,
      now,
      now + Math.max(0, input.config.latencyMs ?? 0) + (execution?.extraLatencyMs ?? 0),
      valid ? 'waiting' : 'unpriced',
      JSON.stringify(payload),
      valid ? qty! : 0,
      valid ? null : 'No frozen executable quantity',
      now,
    );
    if (valid) {
      const id = Number(x.lastInsertRowid);
      this.pending.set(id, this.db.get<Trial>('SELECT * FROM advisory_exits WHERE id=?', id)!);
    }
  }
  due(now = Date.now()) {
    return [...this.pending.values()]
      .filter((t) => t.ready_at <= now)
      .sort((a, b) => (a.book === 0 ? 0 : 1) - (b.book === 0 ? 0 : 1) || a.ready_at - b.ready_at);
  }
  /** Called only with a NEW public depth observation. Never calls the real execution queue. */
  settle(
    symbol: string,
    book: ExitBook | null,
    now: number,
    current: (id: number) => Position | undefined,
    ethOnly = false,
  ) {
    for (const t of this.due(now).filter((t) => t.symbol === symbol)) {
      if (ethOnly && !ethRetreat(t)) continue;
      const x: Payload = JSON.parse(t.payload),
        actual = current(t.position_id);
      if (!actual || actual.entryAt !== t.entry_at) {
        this.finish(t, 'censored', 'Position reset or unavailable', now);
        continue;
      }
      if (actual.fills.some((f) => f.at >= t.trigger_at && f.qty > 0 && f.reason !== 'entry')) {
        this.finish(t, 'censored', 'Actual exit occurred before hypothetical completion', now);
        continue;
      }
      if (now > (x.execution ? t.trigger_at + x.execution.maxWaitMs : t.ready_at + 60000)) {
        this.finish(t, 'unpriced', 'No complete executable fill within the observation window', now);
        continue;
      }
      if (!book || book.receivedAt < t.ready_at) continue;
      book = compactBook(book);
      const bookKey = createHash('sha256')
        .update(JSON.stringify([book.exchangeAt, book.bids, book.asks]))
        .digest('hex');
      const scope = t.book === 0 ? `paper:${t.rule}` : `shadow:${t.position_id}:${t.entry_at}:${t.rule}`;
      const used =
        this.db.get<{ used: number }>(
          'SELECT used FROM advisory_exit_liquidity WHERE scope=? AND symbol=? AND side=? AND book_key=?',
          scope,
          symbol,
          x.position.side,
          bookKey,
        )?.used ?? 0;
      const fill = priceExit(book, x.position.side, t.market_qty - t.market_filled, now, 1000, used);
      if (fill.error || fill.price === null) continue;
      const done = t.market_filled + fill.qty === t.market_qty;
      const quantity = done
        ? x.position.qtyOpen
        : Math.floor((x.originalQty * (t.market_filled + fill.qty)) / t.market_qty) -
          (x.originalQty - x.position.qtyOpen);
      if (quantity <= 0) continue;
      // Preserve funding incurred before the hypothetical close, prorated after partial fills.
      const funding = actual.fills.filter((f) => f.reason === 'funding');
      for (const f of funding.slice(x.fundingCount)) {
        if (f.at > now) break;
        const scaled = { ...f, pnl: (f.pnl * x.position.qtyOpen) / Math.max(1, actual.qtyOpen) };
        x.position.realizedPnl += scaled.pnl;
        x.position.fills.push(scaled);
        x.fundingCount++;
      }
      const price =
        fill.price * (1 + ((x.position.side === 'long' ? -1 : 1) * (x.execution?.slippageBps ?? 0)) / 10000);
      const f = fillExit(x.position, price, quantity, 'advisory-exit', now, x.config, 'depth');
      x.reports.push({
        at: now,
        price,
        qty: quantity,
        marketQty: fill.qty,
        grossFee: f.feeGross ?? f.fee,
        cashFee: f.fee,
        discount: f.feeDiscount ?? 0,
        depth: compactBook(book),
        consumedQty: used,
      });
      const next = {
        market_filled: t.market_filled + fill.qty,
        payload: JSON.stringify(x),
        status: done ? 'filled' : 'partial',
        net: done ? net(x.position) : null,
      };
      this.db.transaction(() => {
        this.db.run(
          'UPDATE advisory_exits SET market_filled=?,payload=?,status=?,net=?,error=NULL,updated_at=? WHERE id=?',
          next.market_filled,
          next.payload,
          next.status,
          next.net,
          now,
          t.id,
        );
        this.db.run(
          'INSERT INTO advisory_exit_liquidity VALUES(?,?,?,?,?,?) ON CONFLICT(scope,symbol,side,book_key) DO UPDATE SET used=used+excluded.used,at=excluded.at',
          scope,
          symbol,
          x.position.side,
          bookKey,
          fill.qty,
          now,
        );
      });
      Object.assign(t, next);
      if (done) this.pending.delete(t.id);
    }
  }
  private finish(t: Trial, status: string, error: string, now: number) {
    this.db.run(
      'UPDATE advisory_exits SET status=?,error=?,updated_at=? WHERE id=?',
      status,
      error,
      now,
      t.id,
    );
    this.pending.delete(t.id);
  }
  resolve(now = Date.now(), ethOnly = false) {
    for (const t of this.pending.values()) {
      if (ethOnly && !ethRetreat(t)) continue;
      const x: Payload = JSON.parse(t.payload);
      if (now > (x.execution ? t.trigger_at + x.execution.maxWaitMs : t.ready_at + 60000))
        this.finish(t, 'unpriced', 'Observation window expired; no inferred fill', now);
    }
    // Funding may be reconciled after a position closed. Revalue only settlements before the hypothetical fill.
    for (const row of this.db.all<{ id: number; payload: string; fills: string; qty: number; net: number }>(
      `SELECT a.id,a.payload,p.fills,p.qty,a.net FROM advisory_exits a INDEXED BY idx_maintenance_trial_state JOIN positions p ON p.id=a.position_id AND p.entry_at=a.entry_at WHERE a.status='filled' ${ethOnly ? "AND a.book=0 AND a.symbol='ETHUSD' AND a.rule LIKE 'scanner-profit-retreat-guard%'" : ''} AND (a.actual_net IS NULL OR EXISTS(SELECT 1 FROM advisory_reconcile r WHERE r.position_id=a.position_id AND r.entry_at=a.entry_at)) AND p.status='closed'`,
    )) {
      const x: Payload = JSON.parse(row.payload),
        actual = JSON.parse(row.fills)?.fills ?? [];
      const amount = reconciledHypotheticalNet(x, actual, row.qty);
      if (Math.abs(amount - row.net) > 1e-9)
        this.db.run('UPDATE advisory_exits SET net=? WHERE id=?', amount, row.id);
    }
    this.db.run(
      `UPDATE advisory_exits INDEXED BY idx_maintenance_trial_state SET actual_net=(SELECT realized_pnl-fees FROM positions p WHERE p.id=position_id AND p.entry_at=advisory_exits.entry_at),
   delta=CASE WHEN status='filled' THEN net-(SELECT realized_pnl-fees FROM positions p WHERE p.id=position_id AND p.entry_at=advisory_exits.entry_at) ELSE NULL END,
   updated_at=? WHERE ${ethOnly ? "book=0 AND symbol='ETHUSD' AND rule LIKE 'scanner-profit-retreat-guard%' AND" : ''} (actual_net IS NULL OR EXISTS(SELECT 1 FROM advisory_reconcile r WHERE r.position_id=advisory_exits.position_id AND r.entry_at=advisory_exits.entry_at))
   AND EXISTS(SELECT 1 FROM positions p WHERE p.id=position_id AND p.entry_at=advisory_exits.entry_at AND p.status='closed')`,
      now,
    );
    if (ethOnly) {
      // The ETH profile does not run the general monitor or its retention sweep.
      this.db.run(
        "DELETE FROM advisory_reconcile WHERE position_id IN (SELECT id FROM positions WHERE symbol='ETHUSD' AND bt=0)",
      );
      this.retreatGuard.reconcile(now);
      for (const study of this.scannerProfit)
        if (study.rule.startsWith('scanner-profit-retreat-guard-')) study.reconcile(now);
      this.db.run(
        "DELETE FROM advisory_exit_liquidity WHERE scope LIKE 'paper:scanner-profit-retreat-guard%' AND symbol='ETHUSD' AND at<?",
        now - 86400000,
      );
      return;
    }
    this.db.run('DELETE FROM advisory_reconcile');
    this.invalidation.reconcile(now);
    this.scannerExits.reconcile(now);
    this.intrabar.reconcile(now);
    this.earlyProfit.reconcile(now);
    this.retreatGuard.reconcile(now);
    for (const study of this.scannerProfit) study.reconcile(now);
    this.db.run(
      "UPDATE advisory_exits INDEXED BY idx_maintenance_trial_state SET status='censored',delta=NULL,error='Actual position unavailable or reset' WHERE status='filled' AND actual_net IS NULL AND NOT EXISTS(SELECT 1 FROM positions p WHERE p.id=position_id AND p.entry_at=advisory_exits.entry_at)",
    );
    this.db.run('DELETE FROM advisory_exit_liquidity WHERE at<?', now - 86400000);
    // Bound storage independently of trading journals. Keep 90 days / 200k checkpoints and 50k trials.
    this.db.run(
      'DELETE FROM advisory_checkpoints WHERE at<? OR id IN (SELECT id FROM advisory_checkpoints ORDER BY id DESC LIMIT -1 OFFSET 200000)',
      now - 90 * 86400000,
    );
    this.db.run(
      "DELETE FROM advisory_exits INDEXED BY idx_maintenance_trial_retention WHERE status NOT IN ('waiting','partial') AND (trigger_at<? OR id IN (SELECT id FROM advisory_exits INDEXED BY idx_maintenance_trial_id ORDER BY id DESC LIMIT -1 OFFSET 50000))",
      now - 90 * 86400000,
    );
  }
  view() {
    const rows = this.db
      .all<any>(`SELECT id,position_id,entry_at,book,scope,symbol,rule,trigger_at,ready_at,status,market_qty,market_filled,net,actual_net,delta,error,
   json_extract(payload,'$.position.riskAmount') risk FROM advisory_exits ORDER BY id DESC LIMIT 300`);
    const summary = this.db
      .all<any>(`SELECT book,scope,rule,count(*) trials,sum(status='filled' AND actual_net IS NOT NULL) resolved,
   sum(CASE WHEN status='filled' AND actual_net IS NOT NULL THEN delta ELSE 0 END) deltaUsd,
   sum(CASE WHEN status='filled' AND actual_net IS NOT NULL THEN delta/json_extract(payload,'$.position.riskAmount') ELSE 0 END) deltaR,
   sum(status IN ('unpriced','censored')) unavailable,sum(status='filled' AND actual_net>0 AND net<0) winnersLost FROM advisory_exits GROUP BY book,scope,rule`);
    return {
      mode: 'advisory' as const,
      version: MONITOR_VERSION,
      at: this.lastTick,
      rules: MONITOR_RULES,
      positions: [...this.states.values()],
      trials: rows,
      summary,
      invalidationStudy: this.invalidation.view(),
      scannerExitStudy: this.scannerExits.view(),
      intrabarStudy: this.intrabar.view(),
      earlyProfitStudy: this.earlyProfit.view(),
      scannerProfitStudy: this.scannerProfitView(),
    };
  }
  private scannerProfitView() {
    const studies = this.scannerProfit.map((s) => ({ study: s, view: s.view() }));
    return {
      rule: 'scanner-subhalf-suite-v1',
      startedAt: Math.min(...studies.map((s) => s.view.startedAt)),
      mode: 'shadow-advisory' as const,
      promotionEligible: false as const,
      description:
        'Fixed scanner-specific hypotheses below 0.5R. Every arm uses the actual unchanged paper or ordinary-shadow trade as control, verified taker entry depth, full costs and delayed/stressed exit depth. No backfilled entries or promotion samples. Historical generic-rule results are discovery only; these new versions collect prospective evidence.',
      profiles: studies.map((s) => ({
        name: s.study.profile!.name,
        rule: s.view.rule,
        description: s.view.description,
      })),
      groups: studies.flatMap((s) =>
        s.view.groups.map((g) => ({ ...g, key: `${s.view.rule}:${g.key}`, profile: s.study.profile!.name })),
      ),
      recent: studies.flatMap((s) => s.view.recent).slice(0, 30),
    };
  }
  detail(id: number) {
    return this.db
      .all<any>(
        'SELECT checkpoint,at,payload FROM advisory_checkpoints WHERE position_id=? ORDER BY at LIMIT 100',
        id,
      )
      .map((x) => ({ ...x, payload: JSON.parse(x.payload) }));
  }
}

export function compactBook(book: ExitBook): ExitBook {
  return { ...book, bids: book.bids.slice(0, 100), asks: book.asks.slice(0, 100) };
}
export function estimateExit(input: WatchInput, depth: ExitBook | null, now: number) {
  if (!input.marketQty) return { netR: null, netUsd: null, coverage: 0 };
  const q = priceExit(depth ? compactBook(depth) : null, input.position.side, input.marketQty, now, 1000);
  if (q.error || q.qty !== input.marketQty || q.price === null)
    return { netR: null, netUsd: null, coverage: q.qty / input.marketQty };
  const p = structuredClone(input.position);
  fillExit(p, q.price, p.qtyOpen, 'advisory-quote', now, input.config, 'depth');
  return { netR: net(p) / p.riskAmount, netUsd: input.book === 0 ? net(p) : null, coverage: 1 };
}
