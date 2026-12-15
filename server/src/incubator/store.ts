import { recordChartReceipt, type ChartReceiptArgs } from '../scanners/chartReceipts.ts';
import { recoverPendingFunnel } from './pendingFunnel.ts';
import { emptyRotation, type RotationState } from './rotation.ts';
import type { TradePolicy } from '../paper/tradePolicy.ts';
import { enrollRestoration, restorationAssessment } from '../evidence/restoration.ts';
import type { AppConfig } from '../config.ts';
import { mirrorRefusal, pairStats } from './gate.ts';
import {
  qualifiedEvidence,
  assessQualifiedEvidence,
  readEvidence,
  evidenceCoverage,
} from '../evidence/trades.ts';
import { withoutCachedBookVeto } from '../risk/marketGate.ts';
/**
 * Incubator state: which stage each scanner/market pair is in, and an audit trail of every move.
 *
 *   candidate ──▶ shadow ──▶ proposed ──(approve)──▶ live ──▶ demote_proposed ──(approve)──▶ shadow
 *        ▲            │           │                                  │
 *        │            └──────▶ retired ◀──(reject)───────────────────┘ (keep: back to live)
 *        └──── after cooldown ────┘
 *
 * The daily job (`npm run incubate`) and the bot both use this; SQLite in WAL mode with a busy
 * timeout lets them share the file.
 */
import type { Db } from '../db.ts';
import type { TradeR } from './gate.ts';

/** `tracked` (decision 139): shadow-traded for an operator's tracker, outside the gate, the slots, the screen and the mirror. */
export type Stage = 'candidate' | 'shadow' | 'proposed' | 'live' | 'demote_proposed' | 'retired' | 'tracked';
export const STAGES: Stage[] = ['proposed', 'demote_proposed', 'shadow', 'candidate', 'live', 'retired'];

export interface PairRow {
  id: number;
  scannerId: string;
  symbol: string;
  tf: string;
  stage: Stage;
  since: number;
  updated: number;
  screen: any | null;
  gate: any | null;
  note: string | null;
}

export interface EventRow {
  id: number;
  at: number;
  pairId: number;
  scannerId: string;
  symbol: string;
  tf: string;
  from: Stage | null;
  to: Stage;
  actor: string;
  evidence: any | null;
}

const toPair = (r: any): PairRow => ({
  id: r.id,
  scannerId: r.scanner_id,
  symbol: r.symbol,
  tf: r.tf,
  stage: r.stage,
  since: r.since,
  updated: r.updated,
  screen: r.screen ? JSON.parse(r.screen) : null,
  gate: r.gate ? JSON.parse(r.gate) : null,
  note: r.note,
});

/** Decision 190: `pending` is an order resting or waiting to fill; it is not an opened trade until it fills, and a lapsed one counts as `other`. */
export interface SignalFunnel {
  historyCapped?: boolean;
  retainedSince?: number | null;
  reasons?: Record<string, number>;
  entries: number;
  opened: number;
  pending: number;
  regime: number;
  cost: number;
  market: number;
  quote: number;
  other: number;
  lastOpenAt: number | null;
}
/** The gate an entry signal's recorded action names (decision 112); the same words the Signals page shows. */
export function funnelClass(
  action: string,
): 'opened' | 'pending' | 'regime' | 'cost' | 'market' | 'quote' | 'other' {
  if (action === 'opened' || action === 'reversed') return 'opened';
  if (action.startsWith('pending')) return 'pending';
  if (action.startsWith('rejected:risk regime') || action.startsWith('rejected:entry alignment'))
    return 'regime';
  if (action.startsWith('rejected:stop too tight')) return 'cost';
  if (action.startsWith('rejected:risk market')) return 'market';
  if (action.startsWith('rejected:unpriceable')) return 'quote';
  return 'other';
}

export class IncubatorStore {
  get decisionDb() {
    return this.db;
  }
  private db: Db;
  noteChartReceipt(...args: ChartReceiptArgs) {
    recordChartReceipt(this.db, ...args);
  }
  /** Installed by the runtime/screen composition root. Raw history stays available for audit. */
  policyFor?: (cell: { scannerId: string; symbol: string; tf: string }) => TradePolicy;
  evidenceConfig?: () => AppConfig;
  private historicalResearch = false;
  constructor(db: Db, opts: { evidenceMode?: 'historical-research' } = {}) {
    this.db = db;
    this.historicalResearch = opts.evidenceMode === 'historical-research';
  }

  /** Keep the same receipts and order, but commit a close's scheduling audit together. */
  noteScheduledShadowScans(
    cells: ReadonlyArray<{ scannerId: string; symbol: string; tf: string }>,
    barTime: number,
  ) {
    if (!cells.length) return;
    this.db.transaction(() => {
      for (const cell of cells) this.noteShadowScan(cell, barTime, 'scheduled');
    });
  }

  /** Scan receipts cannot create positions, enter qualification, or increment forward closes. */
  noteShadowScan(
    cell: { scannerId: string; symbol: string; tf: string },
    barTime: number,
    status: string,
    reason: string | null = null,
    entries = 0,
    at = Date.now(),
  ) {
    if (!Number.isFinite(barTime) || !Number.isFinite(at)) return;
    this.db.run(
      `INSERT INTO shadow_scan_activity VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(scanner_id,symbol,tf) DO UPDATE SET
      bar_time=max(shadow_scan_activity.bar_time,excluded.bar_time),
      at=CASE WHEN excluded.bar_time>=shadow_scan_activity.bar_time THEN excluded.at ELSE shadow_scan_activity.at END,
      status=CASE WHEN excluded.bar_time>=shadow_scan_activity.bar_time THEN excluded.status ELSE shadow_scan_activity.status END,
      reason=CASE WHEN excluded.bar_time>=shadow_scan_activity.bar_time THEN excluded.reason ELSE shadow_scan_activity.reason END,
      last_success_bar=CASE WHEN excluded.last_success_bar IS NOT NULL AND excluded.last_success_bar>=coalesce(shadow_scan_activity.last_success_bar,0) THEN excluded.last_success_bar ELSE shadow_scan_activity.last_success_bar END,
      last_success_at=CASE WHEN excluded.last_success_bar IS NOT NULL AND excluded.last_success_bar>=coalesce(shadow_scan_activity.last_success_bar,0) THEN excluded.last_success_at ELSE shadow_scan_activity.last_success_at END,
      entry_signals=CASE WHEN excluded.bar_time>=shadow_scan_activity.bar_time THEN excluded.entry_signals ELSE shadow_scan_activity.entry_signals END`,
      cell.scannerId,
      cell.symbol,
      cell.tf,
      barTime,
      at,
      status,
      reason?.slice(0, 300) ?? null,
      status === 'scanned' ? barTime : null,
      status === 'scanned' ? at : null,
      entries,
    );
  }
  shadowScanActivity(cell: { scannerId: string; symbol: string; tf: string }) {
    return (
      this.db.get<{
        bar_time: number;
        at: number;
        status: string;
        reason: string | null;
        last_success_bar: number | null;
        last_success_at: number | null;
        entry_signals: number;
      }>(
        'SELECT bar_time,at,status,reason,last_success_bar,last_success_at,entry_signals FROM shadow_scan_activity WHERE scanner_id=? AND symbol=? AND tf=?',
        cell.scannerId,
        cell.symbol,
        cell.tf,
      ) ?? null
    );
  }
  shadowEntriesSince(cell: { scannerId: string; symbol: string; tf: string }, since: number) {
    return this.db.get<{ filled: number; open: number; pending: number }>(
      `SELECT
      coalesce(sum(status IN ('open','closed') AND qty>0),0) filled,
      coalesce(sum(status='open' AND qty_open>0),0) open,coalesce(sum(status='pending'),0) pending
      FROM positions WHERE bt=2 AND scanner_id=? AND symbol=? AND tf=? AND entry_at>=?`,
      cell.scannerId,
      cell.symbol,
      cell.tf,
      since,
    )!;
  }
  get(id: number): PairRow | null {
    const r = this.db.get('SELECT * FROM incubator_pairs WHERE id=?', id);
    return r ? toPair(r) : null;
  }
  /**
   * The market gate's verdict per market as the risk layer last wrote it (decision 104): `true`
   * allowed, `false` refused with its reasons, `null` never judged. The account refuses entries on a
   * refused market, so the judge must not propose one and the admission must not fill a slot with one.
   */
  /**
   * Decision 112: what became of a live cell's entry signals since `since` — opened, or which gate refused them.
   * The account's own record from the signals table; the shadow runner keeps the same shape for shadow pairs.
   */
  signalFunnel(scannerId: string, symbol: string, tf: string, since: number): SignalFunnel {
    const rows = this.db.all<{ action: string; at: number }>(
      "SELECT action, at FROM signals WHERE kind='entry' AND scanner_id=? AND symbol=? AND tf=? AND at>=?",
      scannerId,
      symbol,
      tf,
      since,
    );
    const f: SignalFunnel = {
      entries: 0,
      opened: 0,
      pending: 0,
      regime: 0,
      cost: 0,
      market: 0,
      quote: 0,
      other: 0,
      lastOpenAt: null,
    };
    f.reasons = {};
    for (const r of rows) {
      const reason = r.action || 'unclassified';
      f.reasons[reason] = (f.reasons[reason] ?? 0) + 1;
      f.entries++;
      const k = funnelClass(r.action);
      f[k]++;
      if (k === 'opened') f.lastOpenAt = Math.max(f.lastOpenAt ?? 0, r.at);
    }
    return f;
  }

  /** Filled entries, including still-open positions, keep allocation activity separate from closed outcome evidence. */
  lastAccountEntryAt(scannerId: string, symbol: string, tf: string, since: number): number | null {
    return (
      this.db.get<{ at: number | null }>(
        "SELECT max(entry_at) at FROM positions WHERE bt=0 AND status IN ('open','closed') AND scanner_id=? AND symbol=? AND tf=? AND entry_at>=? AND qty>0",
        scannerId,
        symbol,
        tf,
        since,
      )?.at ?? null
    );
  }
  accountHolds(scannerId: string, symbol: string, tf: string): boolean {
    return !!this.db.get(
      "SELECT 1 FROM positions WHERE bt=0 AND status='open' AND scanner_id=? AND symbol=? AND tf=? AND qty_open>0 LIMIT 1",
      scannerId,
      symbol,
      tf,
    );
  }

  shadowHolds(p: Pick<PairRow, 'scannerId' | 'symbol' | 'tf'>): boolean {
    return !!this.db.get(
      "SELECT 1 FROM positions WHERE bt=2 AND scanner_id=? AND symbol=? AND tf=? AND ((status='open' AND qty_open>0) OR status='pending') LIMIT 1",
      p.scannerId,
      p.symbol,
      p.tf,
    );
  }
  shadowLastEntryAt(p: Pick<PairRow, 'scannerId' | 'symbol' | 'tf'>, since: number): number | null {
    return (
      this.db.get<{ at: number | null }>(
        "SELECT max(entry_at) at FROM positions WHERE bt=2 AND status IN ('open','closed') AND qty>0 AND scanner_id=? AND symbol=? AND tf=? AND entry_at>=?",
        p.scannerId,
        p.symbol,
        p.tf,
        since,
      )?.at ?? null
    );
  }
  shadowLastActivityAt(p: Pick<PairRow, 'scannerId' | 'symbol' | 'tf'>): number | null {
    return (
      this.db.get<{ at: number | null }>(
        "SELECT max(max(entry_at,coalesce(exit_at,entry_at))) at FROM positions WHERE bt=2 AND status IN ('open','closed') AND qty>0 AND scanner_id=? AND symbol=? AND tf=?",
        p.scannerId,
        p.symbol,
        p.tf,
      )?.at ?? null
    );
  }
  quarantineReason(id: string): string | null {
    const row = this.db.get<{ reason: string | null }>(
      'SELECT reason FROM script_health WHERE scanner_id=? AND quarantined=1',
      id,
    );
    return row ? (row.reason ?? 'scanner quarantined') : null;
  }
  rotationState(): RotationState {
    return this.db.kvGet<RotationState>('incubator.rotation') ?? emptyRotation();
  }
  rotationHolds(p: Pick<PairRow, 'scannerId' | 'symbol' | 'tf'>): boolean {
    return !!this.db.get(
      "SELECT 1 FROM positions WHERE bt IN (0,2) AND scanner_id=? AND symbol=? AND tf=? AND ((status='open' AND qty_open>0) OR status='pending') LIMIT 1",
      p.scannerId,
      p.symbol,
      p.tf,
    );
  }
  rotate(old: PairRow, next: PairRow, state: RotationState, now: number, idleSince: number): PairRow {
    return this.db.transaction(() => {
      const current = this.get(old.id);
      if (
        !Number.isFinite(idleSince) ||
        idleSince > now ||
        !current ||
        current.stage !== 'shadow' ||
        current.since !== old.since ||
        idleSince < this.evaluationSince(current, now) ||
        this.get(next.id)?.stage !== 'candidate' ||
        this.rotationHolds(old) ||
        (this.shadowLastActivityAt(old) ?? -Infinity) >= idleSince
      )
        throw new Error('rotation state changed');
      const budget = this.rotationState();
      if ((budget.day === state.day ? budget.used : 0) !== state.used - 1)
        throw new Error('rotation budget changed');
      const evidence = {
        replacementId: next.id,
        until: state.paused[old.id].until,
        since: old.since,
        idleSince,
        lastEntryAt: this.shadowLastEntryAt(old, old.since),
        lastActivityAt: this.shadowLastActivityAt(old),
        reason:
          'no shadow entries or closes during configured idle window; research slot rotated, history retained, not a performance rejection',
      };
      this.moveInside(old, 'candidate', 'rotation', evidence, evidence.reason, now, { keepSince: true });
      const result = this.moveInside(
        next,
        'shadow',
        'screen',
        { rotationFrom: old.id, screen: next.screen },
        'admitted through research rotation',
        now,
      );
      this.db.kvSet('incubator.rotation', state);
      return result;
    });
  }

  /** Decision 112: the shadow runner's record of what became of each shadow pair's signals, by pair key: [at, class] pairs, newest last. */
  shadowFunnel(): Record<string, Array<[number, string, string?]>> {
    return this.db.kvGet<Record<string, Array<[number, string, string?]>>>('incubator.shadowFunnel') ?? {};
  }
  setShadowFunnel(rec: Record<string, Array<[number, string, string?]>>): void {
    this.db.kvSet('incubator.shadowFunnel', rec);
  }

  /** Execution-refusal clocks are separate from the legacy clocks that also counted the promotion turnover floor. */
  /** Decision 125: the last bar each shadow pair acted on. */
  liveMarks(): Record<string, number> | undefined {
    return this.db.kvGet<Record<string, number>>('incubator.liveMarks');
  }
  private publishedDispatch?: string;
  /** The live bridge publishes the counters independently. A busy writer
   * must never hold execution up for this optional diagnostic snapshot. */
  setDispatchStats(rec: Record<string, number>): void {
    const { at, ...counters } = rec;
    const signature = JSON.stringify(counters);
    if (signature === this.publishedDispatch || this.db.inTransaction) return;
    if (this.db.tryMetric('incubator.dispatch', { ...counters, at })) this.publishedDispatch = signature;
  }
  setLiveMarks(rec: Record<string, number>): void {
    this.db.kvSet('incubator.liveMarks', rec);
  }
  /** Decision 132: when this cell was last admitted to the shadow book by the screen, so a cell returning from the account keeps that evidence window. */
  admittedAt(pairId: number): number | null {
    const r = this.db.get<{ at: number }>(
      "SELECT at FROM incubator_events WHERE pair_id=? AND to_stage='shadow' AND actor='screen' ORDER BY at DESC LIMIT 1",
      pairId,
    );
    return r?.at ?? null;
  }
  marketOut(): Record<string, number> {
    return this.db.kvGet<Record<string, number>>('incubator.marketOut.execution') ?? {};
  }
  setMarketOut(rec: Record<string, number>): void {
    this.db.kvSet('incubator.marketOut.execution', rec);
  }

  /** Decision 184: how old the market gate's verdicts may be before the incubator treats them as stale (three refreshes). */
  marketStaleMs = 3 * 3600_000;
  marketsToday(
    now = Date.now(),
    maxAgeMs = this.marketStaleMs,
  ): Map<string, { allowed: boolean; reasons: string[]; turnoverUsd: number | null; stale?: boolean }> {
    const kv = this.db.kvGet<{
      enabled?: boolean;
      freshDepth?: boolean;
      at?: number;
      markets?: Array<{ symbol: string; allowed: boolean; reasons?: string[]; turnoverUsd?: number | null }>;
    }>('risk.marketsToday');
    const out = new Map<
      string,
      { allowed: boolean; reasons: string[]; turnoverUsd: number | null; stale?: boolean }
    >();
    if (!kv || kv.enabled === false) return out;
    // decision 184: verdicts older than three refreshes are stale; the account's own gate already refuses on them, and
    // the incubator's proposals and admissions wait as well (the screen's universe keeps the last verdicts)
    const stale = typeof kv.at === 'number' && now - kv.at > maxAgeMs;
    for (const m of kv.markets ?? [])
      out.set(m.symbol, {
        ...(kv.freshDepth
          ? withoutCachedBookVeto({ allowed: Boolean(m.allowed), reasons: m.reasons ?? [] })
          : { allowed: Boolean(m.allowed), reasons: m.reasons ?? [] }),
        turnoverUsd: typeof m.turnoverUsd === 'number' ? m.turnoverUsd : null,
        ...(stale ? { stale: true } : {}),
      });
    return out;
  }

  find(scannerId: string, symbol: string, tf: string): PairRow | null {
    const r = this.db.get(
      'SELECT * FROM incubator_pairs WHERE scanner_id=? AND symbol=? AND tf=?',
      scannerId,
      symbol,
      tf,
    );
    return r ? toPair(r) : null;
  }
  list(stages?: Stage[]): PairRow[] {
    const rows = stages?.length
      ? this.db.all(
          `SELECT * FROM incubator_pairs WHERE stage IN (${stages.map(() => '?').join(',')}) ORDER BY updated DESC`,
          ...stages,
        )
      : this.db.all('SELECT * FROM incubator_pairs ORDER BY updated DESC');
    return rows.map(toPair);
  }
  counts(): Record<string, number> {
    return Object.fromEntries(
      this.db
        .all<{ stage: string; n: number }>('SELECT stage, COUNT(*) n FROM incubator_pairs GROUP BY stage')
        .map((r) => [r.stage, r.n]),
    );
  }

  /** Create the pair in `stage`, or move it there, and log the move with its evidence. */
  move(
    p: { scannerId: string; symbol: string; tf: string },
    to: Stage,
    actor: string,
    evidence: any = null,
    note: string | null = null,
    at = Date.now(),
    opts: { keepSince?: boolean; since?: number } = {},
  ): PairRow {
    return this.db.transaction(() => this.moveInside(p, to, actor, evidence, note, at, opts));
  }

  private moveInside(
    p: { scannerId: string; symbol: string; tf: string },
    to: Stage,
    actor: string,
    evidence: any,
    note: string | null,
    at: number,
    opts: { keepSince?: boolean; since?: number } = {},
  ): PairRow {
    const cur = this.find(p.scannerId, p.symbol, p.tf);
    if (cur && cur.stage === to) {
      this.db.run(
        'UPDATE incubator_pairs SET updated=?, note=COALESCE(?, note) WHERE id=?',
        at,
        note,
        cur.id,
      );
      return this.get(cur.id)!;
    }
    let id: number;
    // keepSince: shadow ⇄ proposed and live → demote_proposed are judged on the same evidence window
    if (cur) {
      this.db.run(
        'UPDATE incubator_pairs SET stage=?, since=?, updated=?, note=? WHERE id=?',
        to,
        opts.since ?? (opts.keepSince ? cur.since : at),
        at,
        note,
        cur.id,
      );
      id = cur.id;
    } else
      id = Number(
        this.db.run(
          'INSERT INTO incubator_pairs(scanner_id, symbol, tf, stage, since, updated, note) VALUES (?,?,?,?,?,?,?)',
          p.scannerId,
          p.symbol,
          p.tf,
          to,
          at,
          at,
          note,
        ).lastInsertRowid,
      );
    this.db.run(
      'INSERT INTO incubator_events(at, pair_id, scanner_id, symbol, tf, from_stage, to_stage, actor, evidence) VALUES (?,?,?,?,?,?,?,?,?)',
      at,
      id,
      p.scannerId,
      p.symbol,
      p.tf,
      cur?.stage ?? null,
      to,
      actor,
      evidence === null ? null : JSON.stringify(evidence),
    );
    return this.get(id)!;
  }

  /**
   * Decision 151: the engine changed under the pair, so its evidence restarts. The stage stays; `since` (the start of the
   * window the gate judges, and of its deadline clock) moves to `at`. Logged as an event from the stage to itself.
   */
  restartEvidence(id: number, actor: string, note: string, at = Date.now()): PairRow | null {
    const cur = this.get(id);
    if (!cur) return null;
    this.db.transaction(() => {
      this.db.run('UPDATE incubator_pairs SET since=?, updated=?, note=? WHERE id=?', at, at, note, id);
      this.db.run(
        'INSERT INTO incubator_events(at, pair_id, scanner_id, symbol, tf, from_stage, to_stage, actor, evidence) VALUES (?,?,?,?,?,?,?,?,?)',
        at,
        id,
        cur.scannerId,
        cur.symbol,
        cur.tf,
        cur.stage,
        cur.stage,
        actor,
        JSON.stringify({ restarted: { since: cur.since, note } }),
      );
    });
    return this.get(id);
  }
  /** Decision 151: a candidate's screen was made on another engine; it is kept for the record but no longer admits the pair. */
  expireScreen(id: number, actor: string, note: string, at = Date.now()): PairRow | null {
    const cur = this.get(id);
    if (!cur?.screen) return cur ?? null;
    this.db.transaction(() => {
      this.db.run(
        'UPDATE incubator_pairs SET screen=?, updated=?, note=? WHERE id=?',
        JSON.stringify({ ...cur.screen, at: 0, expiredAt: at, expiredBy: note }),
        at,
        note,
        id,
      );
      this.db.run(
        'INSERT INTO incubator_events(at, pair_id, scanner_id, symbol, tf, from_stage, to_stage, actor, evidence) VALUES (?,?,?,?,?,?,?,?,?)',
        at,
        id,
        cur.scannerId,
        cur.symbol,
        cur.tf,
        cur.stage,
        cur.stage,
        actor,
        JSON.stringify({ screenExpired: { at: cur.screen.at, note } }),
      );
    });
    return this.get(id);
  }

  setScreen(id: number, screen: any, at = Date.now()) {
    this.db.run('UPDATE incubator_pairs SET screen=?, updated=? WHERE id=?', JSON.stringify(screen), at, id);
  }
  setGate(id: number, gate: any, at = Date.now()) {
    this.db.run('UPDATE incubator_pairs SET gate=?, updated=? WHERE id=?', JSON.stringify(gate), at, id);
  }

  events(limit = 100, pairId?: number): EventRow[] {
    const rows = pairId
      ? this.db.all(
          'SELECT * FROM incubator_events WHERE pair_id=? ORDER BY at DESC, id DESC LIMIT ?',
          pairId,
          limit,
        )
      : this.db.all('SELECT * FROM incubator_events ORDER BY at DESC, id DESC LIMIT ?', limit);
    return rows.map((r: any) => ({
      id: r.id,
      at: r.at,
      pairId: r.pair_id,
      scannerId: r.scanner_id,
      symbol: r.symbol,
      tf: r.tf,
      from: r.from_stage,
      to: r.to_stage,
      actor: r.actor,
      evidence: r.evidence ? JSON.parse(r.evidence) : null,
    }));
  }

  /**
   * Decision 171: the pair's last demotion (live or demote_proposed → shadow) and the gate's reason for it, read from the
   * demotion proposal that preceded it; the reason is null for the operator's own demotion. Null if never demoted.
   */
  lastDemotion(pairId: number): { at: number; reason: string | null } | null {
    const d = this.db.get<{ at: number; from_stage: string; evidence: string | null }>(
      "SELECT at, from_stage, evidence FROM incubator_events WHERE pair_id=? AND from_stage IN ('live','demote_proposed') AND to_stage='shadow' ORDER BY at DESC, id DESC LIMIT 1",
      pairId,
    );
    if (!d) return null;
    // decision 184: a demotion straight from live (the operator's) carries its own reason in its event; only one that
    // went through a proposal reads the proposal's (a rejected, older proposal is not this demotion's reason)
    if (d.from_stage !== 'demote_proposed') {
      let own: string | null = null;
      try {
        own = d.evidence ? (JSON.parse(d.evidence)?.reason ?? null) : null;
      } catch {
        own = null;
      }
      return { at: d.at, reason: own };
    }
    const p = this.db.get<{ evidence: string | null }>(
      "SELECT evidence FROM incubator_events WHERE pair_id=? AND to_stage='demote_proposed' AND at<=? ORDER BY at DESC, id DESC LIMIT 1",
      pairId,
      d.at,
    );
    let reason: string | null = null;
    try {
      reason = p?.evidence ? (JSON.parse(p.evidence)?.reason ?? null) : null;
    } catch {
      reason = null;
    }
    return { at: d.at, reason };
  }

  /** Promotions to live since `since`, for the weekly limit. */
  promotionsSince(since: number): number {
    return (
      this.db.get<{ n: number }>(
        "SELECT COUNT(*) n FROM incubator_events WHERE to_stage='live' AND from_stage='proposed' AND at>=?",
        since,
      )?.n ?? 0
    );
  }

  /** Closed trades of one pair in one book (0 live, 2 shadow), in R. */
  trades(scannerId: string, symbol: string, tf: string, book: number): TradeR[] {
    return this.db
      .all<any>(
        `SELECT side, entry_at, exit_at, realized_pnl, fees, risk_amount, peak_r FROM positions WHERE bt=? AND status='closed' AND scanner_id=? AND symbol=? AND tf=? AND risk_amount > 0 AND NOT EXISTS (SELECT 1 FROM evidence_flags f WHERE f.position_id=positions.id AND f.entry_at=positions.entry_at AND f.status='quarantined') ORDER BY exit_at`,
        book,
        scannerId,
        symbol,
        tf,
      )
      .map((r) => ({
        entryAt: r.entry_at,
        exitAt: r.exit_at,
        r: (r.realized_pnl - r.fees) / r.risk_amount,
        side: r.side,
        peakR: r.peak_r ?? undefined,
      }));
  }
  pendingFunnelRecovery(observations: Array<{ key: string; at: number }>, at = Date.now()) {
    return recoverPendingFunnel(this.db, observations, at);
  }
  qualifiedTrades(scannerId: string, symbol: string, tf: string, book = 2, at = Date.now()): TradeR[] {
    // Missing runtime policy cannot certify trades. Offline gate research must opt in explicitly.
    if (!this.policyFor) return this.historicalResearch ? this.trades(scannerId, symbol, tf, book) : [];
    const p = this.policyFor({ scannerId, symbol, tf });
    if (book === 2) this.ensureRestoration({ scannerId, symbol, tf }, p, at);
    return qualifiedEvidence(this.db, { scannerId, symbol, tf }, p, { book, at });
  }
  private ensureRestoration(
    cell: { scannerId: string; symbol: string; tf: string },
    policy: TradePolicy,
    at: number,
  ) {
    if (
      !this.evidenceConfig ||
      this.db.get('SELECT 1 FROM evidence_restorations WHERE strategy_id=?', policy.strategyId)
    )
      return;
    const exact = readEvidence(this.db, cell, policy, { at });
    const compatible = readEvidence(this.db, cell, policy, { at, compatibility: 'full-fee' });
    enrollRestoration(this.db, cell, policy, this.evidenceConfig(), exact, compatible, at);
  }
  startRestorations(at = Date.now()) {
    for (const _ of this.startRestorationSteps(at)) {
      /* synchronous CLI */
    }
  }
  *startRestorationSteps(at = Date.now()): Generator<void> {
    if (!this.policyFor) return;
    for (const cell of this.list(['shadow', 'proposed'])) {
      yield;
      if (this.get(cell.id)?.stage === cell.stage) this.ensureRestoration(cell, this.policyFor(cell), at);
    }
  }
  /** Enrolled forward experiments need timely collection even while copying is held.
   * This is scheduling metadata only: no new enrollment, qualification or stage change. */
  forwardCollectionKeys(at = Date.now()): ReadonlySet<string> {
    const keys = new Set<string>();
    if (!this.policyFor) return keys;
    const rows = this.db.all<{ scannerId: string; symbol: string; tf: string; strategyId: string }>(
      `SELECT
      r.scanner_id scannerId,r.symbol,r.tf,r.strategy_id strategyId
      FROM evidence_restorations r JOIN incubator_pairs p
      ON p.scanner_id=r.scanner_id AND p.symbol=r.symbol AND p.tf=r.tf
      WHERE p.stage IN ('shadow','proposed') AND r.started_at<=?`,
      at,
    );
    for (const r of rows)
      if (this.policyFor(r).strategyId === r.strategyId) keys.add(`${r.scannerId}:${r.symbol}:${r.tf}`);
    return keys;
  }
  /** Scheduling hints only. The close-time copy check still validates every
   * replay proof and decides whether the cell is short of its real sample. */
  async replayCollectionKeys(at = Date.now()): Promise<ReadonlySet<string>> {
    const keys = new Set<string>();
    if (!this.policyFor) return keys;
    const active = new Set(
      this.db
        .all<{ scannerId: string; symbol: string; tf: string }>(
          "SELECT scanner_id scannerId,symbol,tf FROM incubator_pairs WHERE stage IN ('shadow','proposed')",
        )
        .map((r) => `${r.scannerId}:${r.symbol}:${r.tf}`),
    );
    const rows = this.db.all<{ strategyId: string; scannerId: string; symbol: string; tf: string }>(
      `SELECT strategy_id strategyId,
      json_extract(proof,'$.policy.scannerId') scannerId,json_extract(proof,'$.policy.symbol') symbol,json_extract(proof,'$.policy.tf') tf
      FROM shadow_execution_cohorts WHERE recorded_at<=? AND json_valid(proof)
      AND json_extract(CASE WHEN json_valid(proof) THEN proof ELSE '{}' END,'$.version')=1`,
      at,
    );
    let deadline = performance.now() + 10;
    for (const r of rows) {
      const key = `${r.scannerId}:${r.symbol}:${r.tf}`;
      if (active.has(key) && this.policyFor(r).strategyId === r.strategyId) keys.add(key);
      if (performance.now() >= deadline) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        deadline = performance.now() + 10;
      }
    }
    return keys;
  }
  restoration(cell: { scannerId: string; symbol: string; tf: string }, at = Date.now()) {
    if (
      !this.policyFor ||
      !this.db.get(
        'SELECT 1 FROM evidence_restorations WHERE scanner_id=? AND symbol=? AND tf=?',
        cell.scannerId,
        cell.symbol,
        cell.tf,
      )
    )
      return null;
    const policy = this.policyFor(cell);
    return restorationAssessment(this.db, cell, policy, readEvidence(this.db, cell, policy, { at }), at);
  }
  /** A new policy's forward test owns its lifecycle clock. Historical admission is audit metadata. */
  evaluationSince(
    cell: { scannerId: string; symbol: string; tf: string; since: number },
    at = Date.now(),
  ): number {
    if (!this.policyFor) return cell.since;
    const row = this.db.get<{ started_at: number }>(
      'SELECT started_at FROM evidence_restorations WHERE strategy_id=? AND started_at<=?',
      this.policyFor(cell).strategyId,
      at,
    );
    return Math.max(cell.since, row?.started_at ?? cell.since);
  }
  /** Retirement judges the current execution policy, including losses while restoration
   * qualification is held. Old policies and tracker observations cannot decide its performance. */
  shadowEvaluation(cell: { scannerId: string; symbol: string; tf: string; since: number }, at = Date.now()) {
    const restoration = this.restoration(cell, at),
      since = this.evaluationSince(cell, at);
    const trades = this.policyFor
      ? readEvidence(this.db, cell, this.policyFor(cell), { at })
      : this.historicalResearch
        ? this.trades(cell.scannerId, cell.symbol, cell.tf, 2)
        : [];
    return { restoration, since, trades: trades.filter((t) => t.entryAt >= since && t.exitAt < at) };
  }
  restorationRefusal(
    cell: { scannerId: string; symbol: string; tf: string },
    at = Date.now(),
  ): string | null {
    if (!this.policyFor) return null;
    this.ensureRestoration(cell, this.policyFor(cell), at);
    const r = this.restoration(cell, at);
    return r && !r.passed ? `restored cell in forward shadow evaluation: ${r.reasons.join('; ')}` : null;
  }
  copyRefusal(
    cell: { scannerId: string; symbol: string; tf: string },
    mirror: AppConfig['incubator']['mirror'],
    turnover: number | null,
    at = Date.now(),
    { readOnly = false } = {},
  ) {
    const quarantine = this.quarantineReason(cell.scannerId);
    if (quarantine) return `scanner quarantined: ${quarantine}`;
    // The evidence-only gate is also used for restoration enrollment. Keep that
    // independent of market availability, but never label an unverified copy ready.
    const marketMissing =
      (mirror?.minTurnoverUsd ?? 0) > 0 && (turnover === null || !Number.isFinite(turnover))
        ? 'market data unavailable: 24h turnover not verified for copy'
        : null;
    if (readOnly) return this.copyReadiness(cell, mirror, turnover, at).reason;
    return (
      this.restorationRefusal(cell, at) ??
      marketMissing ??
      mirrorRefusal(mirror, this.qualifiedTrades(cell.scannerId, cell.symbol, cell.tf, 2, at), turnover)
    );
  }
  /** Read-only explanation of the exact sample used by copying. Stage age and raw
   * journal history cannot silently remove/add closes to this displayed sample. */
  copyReadiness(
    cell: { scannerId: string; symbol: string; tf: string },
    mirror: AppConfig['incubator']['mirror'],
    turnover: number | null,
    at = Date.now(),
  ) {
    return this.copyAssessment(cell, mirror, turnover, at).paperCopy;
  }
  /** UI callers can display restoration and copying from the same fresh sample. */
  copyAssessment(
    cell: { scannerId: string; symbol: string; tf: string },
    mirror: AppConfig['incubator']['mirror'],
    turnover: number | null,
    at = Date.now(),
  ) {
    const policy = this.policyFor?.(cell);
    const assessment = assessQualifiedEvidence(this.db, cell, policy, { at });
    const trades = assessment.qualified,
      restoration = assessment.assessment;
    const available = restoration && !restoration.passed ? assessment.exact : trades;
    const count = (basis: string, rows = trades) => rows.filter((t) => (t.basis ?? 'exact') === basis).length;
    const since = trades.length ? Math.min(...trades.map((t) => t.entryAt)) : at;
    const evidence = {
      at,
      minTrades: mirror?.minTrades ?? 0,
      minNetR: mirror?.minNetR ?? null,
      stats: pairStats(trades, since, at),
      exact: count('exact'),
      replayed: count('execution-replay'),
      feeCompatible: count('full-fee'),
      available: available.length,
      availableReplayed: count('execution-replay', available),
    };
    const quarantine = this.quarantineReason(cell.scannerId);
    const marketMissing =
      (mirror?.minTurnoverUsd ?? 0) > 0 && (turnover === null || !Number.isFinite(turnover))
        ? 'market data unavailable: 24h turnover not verified for copy'
        : null;
    const reason = quarantine
      ? `scanner quarantined: ${quarantine}`
      : restoration && !restoration.passed
        ? `restored cell in forward shadow evaluation: ${restoration.reasons.join('; ')}`
        : (marketMissing ?? mirrorRefusal(mirror, trades, turnover));
    return { restoration, paperCopy: { eligible: reason === null, reason, evidence } };
  }
  policyEvidence(cell: { scannerId: string; symbol: string; tf: string }, at = Date.now()) {
    if (!this.policyFor) return { mode: 'unconfigured' as const };
    const p = this.policyFor(cell),
      coverage = evidenceCoverage(this.db, cell, 2, p, at);
    return {
      mode: 'compatible' as const,
      policyId: p.id,
      strategyId: p.strategyId,
      ...coverage,
      qualified: this.qualifiedTrades(cell.scannerId, cell.symbol, cell.tf, 2, at).length,
    };
  }
  /** Closed live trades on a market, any scanner: the overlap check compares against these. */
  liveTradesOn(symbol: string, excludeScanner?: string): TradeR[] {
    return this.db
      .all<any>(
        `SELECT side, entry_at, exit_at, realized_pnl, fees, risk_amount, scanner_id FROM positions WHERE bt=0 AND status='closed' AND symbol=? AND risk_amount > 0 AND NOT EXISTS (SELECT 1 FROM evidence_flags f WHERE f.position_id=positions.id AND f.entry_at=positions.entry_at AND f.status='quarantined')`,
        symbol,
      )
      .filter((r) => r.scanner_id !== excludeScanner)
      .map((r) => ({
        entryAt: r.entry_at,
        exitAt: r.exit_at,
        r: (r.realized_pnl - r.fees) / r.risk_amount,
        side: r.side,
      }));
  }
  openShadowCount(scannerId: string, symbol: string, tf: string): number {
    return (
      this.db.get<{ n: number }>(
        "SELECT COUNT(*) n FROM positions WHERE bt=2 AND status='open' AND scanner_id=? AND symbol=? AND tf=?",
        scannerId,
        symbol,
        tf,
      )?.n ?? 0
    );
  }
}
