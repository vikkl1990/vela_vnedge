import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import type { Db } from '../db.ts';
import type { PaperConfig } from '../config.ts';
import type { SelectionStudyView } from '../../../shared/signalFlow.ts';
// Bind the ranking and its point-in-time estimator, without resetting any scanner evidence.
const PRODUCER_FILES = [
  'candidateSelection.ts',
  '../scanners/engine.ts',
  '../paper/feeBudget.ts',
  '../paper/costs.ts',
  '../paper/entryProtection.ts',
  '../paper/logic.ts',
];
export const SELECTION_STUDY =
  'cost-ready-set-v1:' +
  createHash('sha256')
    .update(
      JSON.stringify(
        PRODUCER_FILES.map((file) => [file, readFileSync(new URL(file, import.meta.url), 'utf8')]),
      ),
    )
    .digest('hex')
    .slice(0, 16);
export const SELECTION_WAIT_MS = 2000;
export interface SelectionObservation {
  key: string;
  signalId: number;
  scannerId: string;
  symbol: string;
  tf: string;
  side: 'long' | 'short';
  closeAt: number;
  receivedAt: number;
  readyAt: number;
  deadline: number;
  environment: string;
  policyId: string;
  sourceHash: string | null;
  fingerprint: string;
  feeR: number | null;
  unavailable: string | null;
  inputs?: { policy: unknown; event: unknown; market: unknown; quote: unknown };
}
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const selectionWindowId = (c: SelectionObservation) =>
  hash([SELECTION_STUDY, c.environment, c.closeAt, c.side]);
/** Lower cost is only an economic hypothesis, never an estimate of scanner edge or a gate. */
export function chooseCandidate(items: SelectionObservation[], cutoff: number): SelectionObservation | null {
  return (
    items
      .filter(
        (c) =>
          c.sourceHash &&
          c.policyId &&
          c.fingerprint &&
          c.readyAt <= cutoff &&
          c.deadline >= cutoff &&
          c.feeR !== null &&
          Number.isFinite(c.feeR) &&
          c.feeR >= 0 &&
          !c.unavailable,
      )
      .sort((a, b) => a.feeR! - b.feeR! || hash([a.key, cutoff]).localeCompare(hash([b.key, cutoff])))[0] ??
    null
  );
}
export function restingSelection(
  paper: PaperConfig,
  cell: { scannerId: string; symbol: string; tf: string },
) {
  const p = paper.limitEntry;
  return (
    !!(p?.enabled && p.books.includes('account') && p.tfs.includes(cell.tf)) ||
    !!paper.reclaimTrials?.some(
      (r) => r.enabled && r.scannerId === cell.scannerId && r.symbol === cell.symbol && r.tf === cell.tf,
    )
  );
}
/** Prospective choice comparison. No positions, fills, training rows or promotion evidence are written.
 * Sealed inputs cannot acquire later scores, prices or outcome-based exclusions. */
export class CandidateSelectionStudy {
  private db: Db;
  private generation = randomUUID();
  constructor(db: Db) {
    this.db = db;
    db.run(`CREATE TABLE IF NOT EXISTS entry_selection_candidates(
      event_key TEXT PRIMARY KEY,signal_id INTEGER NOT NULL UNIQUE,window_id TEXT NOT NULL,
      ready_at INTEGER NOT NULL,payload TEXT NOT NULL)`);
    db.run(
      'CREATE INDEX IF NOT EXISTS idx_selection_window ON entry_selection_candidates(window_id,ready_at)',
    );
    db.run(`CREATE TABLE IF NOT EXISTS entry_selection_windows(
      id TEXT PRIMARY KEY,version TEXT NOT NULL,first_at INTEGER NOT NULL,cutoff_at INTEGER NOT NULL,
      side TEXT NOT NULL,sealed_at INTEGER,candidate_id INTEGER,candidates INTEGER,ranked INTEGER,generation TEXT NOT NULL DEFAULT '')`);
    db.run(
      'CREATE INDEX IF NOT EXISTS idx_selection_unsealed ON entry_selection_windows(sealed_at,first_at)',
    );
    if (
      !db
        .all<{ name: string }>('PRAGMA table_info(entry_selection_windows)')
        .some((c) => c.name === 'generation')
    )
      db.run("ALTER TABLE entry_selection_windows ADD COLUMN generation TEXT NOT NULL DEFAULT ''");
  }
  collect(c: SelectionObservation) {
    if (
      !Number.isSafeInteger(c.signalId) ||
      c.signalId < 1 ||
      ![c.closeAt, c.receivedAt, c.readyAt, c.deadline].every(Number.isSafeInteger) ||
      c.closeAt > c.receivedAt ||
      c.readyAt < c.receivedAt ||
      c.deadline < c.readyAt
    )
      return;
    const id = selectionWindowId(c);
    this.db.transaction(() => {
      // Receipt identity is immutable. Recovery cannot improve its original input snapshot.
      const existing = this.db.get('SELECT 1 FROM entry_selection_candidates WHERE event_key=?', c.key);
      if (existing) return;
      this.db.run(
        'INSERT INTO entry_selection_candidates VALUES(?,?,?,?,?)',
        c.key,
        c.signalId,
        id,
        c.readyAt,
        JSON.stringify(c),
      );
      this.db.run(
        `INSERT OR IGNORE INTO entry_selection_windows(id,version,first_at,cutoff_at,side,generation) VALUES(?,?,?,?,?,?)`,
        id,
        SELECTION_STUDY,
        c.readyAt,
        c.readyAt + SELECTION_WAIT_MS,
        c.side,
        this.generation,
      );
    });
  }
  seal(now = Date.now()) {
    // One small existing recovery tick; never enqueue Pine or perform a replay on execution.
    const windows = this.db.all<any>(
      'SELECT * FROM entry_selection_windows WHERE sealed_at IS NULL AND cutoff_at<=? ORDER BY first_at LIMIT 20',
      now,
    );
    for (const w of windows) {
      const cs = this.db
        .all<{ payload: string }>(
          'SELECT payload FROM entry_selection_candidates WHERE window_id=? AND ready_at<=? ORDER BY ready_at,event_key LIMIT 257',
          w.id,
          w.cutoff_at,
        )
        .map((r) => JSON.parse(r.payload) as SelectionObservation);
      // Oversized cohorts are explicit gaps, never cherry-picked down to a profitable subset.
      const interrupted = w.generation !== this.generation;
      const ranked = interrupted ? -1 : cs.filter((c) => chooseCandidate([c], w.cutoff_at)).length;
      const pick = interrupted || cs.length > 256 ? null : chooseCandidate(cs, w.cutoff_at);
      this.db.run(
        'UPDATE entry_selection_windows SET sealed_at=?,candidate_id=?,candidates=?,ranked=? WHERE id=? AND sealed_at IS NULL',
        now,
        pick?.signalId ?? null,
        cs.length,
        ranked,
        w.id,
      );
    }
  }
}
/** Cheap, bounded API projection. Outcome joins are intentionally not portrayed as portfolio replay. */
export function selectionStudyView(db: Db): SelectionStudyView {
  const counts = db.get<any>('SELECT count(*) candidates FROM entry_selection_candidates')!;
  const windows = db.all<any>(
    `SELECT w.*,
    (SELECT i.signal_id FROM entry_selection_candidates c JOIN signal_inbox i ON i.signal_id=c.signal_id
      WHERE c.window_id=w.id AND c.ready_at<=w.cutoff_at AND i.completed_at<=w.cutoff_at
      AND (i.outcome IN ('opened','reversed') OR i.outcome LIKE 'pending:%') ORDER BY i.completed_at,i.signal_id LIMIT 1) control_id
    FROM entry_selection_windows w WHERE w.sealed_at IS NOT NULL AND w.version=? ORDER BY w.first_at DESC LIMIT 100`,
    SELECTION_STUDY,
  );
  const recent = windows.map((w) => ({
    id: w.id,
    at: w.cutoff_at,
    side: w.side,
    candidates: w.candidates,
    controlSignalId: w.control_id ?? null,
    candidateSignalId: w.candidate_id ?? null,
    changed: w.control_id != null && w.candidate_id != null && w.control_id !== w.candidate_id,
    status:
      w.ranked < 0
        ? 'restart gap; cutoff coverage unverified'
        : w.candidates > 256
          ? 'oversized input gap'
          : w.candidate_id == null
            ? 'no rankable current inputs'
            : w.control_id == null
              ? 'control not admitted by cutoff'
              : 'requires causal shared-portfolio replay',
  }));
  return {
    version: SELECTION_STUDY,
    mode: 'shadow-observation',
    promotionEligible: false,
    paperSelectionChanged: false,
    candidates: counts.candidates,
    windows: windows.length,
    changedChoices: recent.filter((w) => w.changed).length,
    unranked: windows.reduce((n, w) => n + Math.max(0, w.candidates - Math.max(0, w.ranked)), 0),
    comparablePortfolioReplays: 0,
    verdict: 'not-proven',
    recent,
    limitations: [
      'Latest 100 sealed windows. Paper ordering, waits, gates, sizing and execution are unchanged.',
      'Candidate uses a two-second observation window and lower estimated full taker top-of-book cost in R recorded at readiness. It is not a refreshed executable price at the later selection cutoff. Missing/stale quotes and resting/reclaim entries remain unranked.',
      'Ranking does not establish admission: every original evidence, risk, liquidity and fee check remains required.',
      'No hypothetical fills or profit are invented. Independent shadow outcomes are not a feasible shared account portfolio.',
      'Paper change requires complete tick/depth replay at the later selection time, native exits, partial fills, all risk/margin constraints and costs; then prospective out-of-sample improvement.',
    ],
  };
}
