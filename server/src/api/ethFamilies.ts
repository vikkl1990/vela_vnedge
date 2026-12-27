import type { AppConfig } from '../config.ts';
import { TF_SECONDS } from '../config.ts';
import type { Db } from '../db.ts';
import { willyContract } from '../scanners/willyContracts.ts';
import { readFrameBlocks, scoreSignals } from '../scanners/adapt.ts';
import type { ScoreReport } from '../../../shared/ethFamilies.ts';
import {
  ETH_FAMILIES,
  familyOf,
  type EthFamily,
  type FamilyCell,
  type FamilyReport,
  type FamilyScanner,
} from '../../../shared/ethFamilies.ts';

type Meta = { id: string; name: string; file: string };
type Row = { scanner_id: string; tf: string; kind: string; n: number; taken: number };
type Last = {
  scanner_id: string;
  tf: string;
  at: number;
  kind: string;
  side: string | null;
  action: string | null;
};

/**
 * Every enabled ETH scanner, grouped by script family, with what it recorded on each of its
 * timeframes since `from`. Read-only: two queries over the signals table.
 */
export function ethFamilyReport(
  db: Db,
  cfg: AppConfig,
  meta: (id: string) => Meta | undefined,
  frames: readonly string[],
  from: number,
  now: number,
): FamilyReport {
  const counts = db.all<Row>(
    `SELECT scanner_id, tf, kind, count(*) n,
            sum(CASE WHEN kind='entry' AND (action LIKE 'opened%' OR action LIKE 'pending%') THEN 1 ELSE 0 END) taken
       FROM signals WHERE symbol='ETHUSD' AND at>=? GROUP BY scanner_id, tf, kind`,
    from,
  );
  const lasts = db.all<Last>(
    `SELECT s.scanner_id, s.tf, s.at, s.kind, s.side, s.action FROM signals s
       JOIN (SELECT scanner_id, tf, max(at) at FROM signals
              WHERE symbol='ETHUSD' AND at>=? AND kind!='info' GROUP BY scanner_id, tf) m
         ON m.scanner_id=s.scanner_id AND m.tf=s.tf AND m.at=s.at
      WHERE s.symbol='ETHUSD' AND s.kind!='info'`,
    from,
  );
  const blocks = readFrameBlocks(db);
  const cells = new Map<string, FamilyCell>();
  const cell = (id: string, tf: string) => {
    const k = id + '|' + tf;
    let c = cells.get(k);
    if (!c) cells.set(k, (c = { entries: 0, exits: 0, info: 0, taken: 0, last: null }));
    return c;
  };
  for (const r of counts) {
    const c = cell(r.scanner_id, r.tf);
    if (r.kind === 'entry') {
      c.entries += r.n;
      c.taken += r.taken;
    } else if (r.kind === 'exit') c.exits += r.n;
    else c.info += r.n;
  }
  for (const l of lasts) {
    const c = cell(l.scanner_id, l.tf);
    if (!c.last || l.at > c.last.at) c.last = { at: l.at, kind: l.kind, side: l.side, action: l.action };
  }
  const families = Object.fromEntries(ETH_FAMILIES.map((f) => [f, [] as FamilyScanner[]])) as Record<
    EthFamily,
    FamilyScanner[]
  >;
  for (const [id, sc] of Object.entries(cfg.scanners)) {
    if (!sc.enabled) continue;
    const m = meta(id);
    const family = familyOf(m ?? { id, name: id, file: '' }, !!willyContract(id));
    if (!family) continue;
    const assigned = frames.filter((tf) => sc.pairs?.some((p) => p.symbol === 'ETHUSD' && p.tf === tf));
    if (!assigned.length) continue;
    families[family].push({
      id,
      name: willyContract(id)?.name ?? m?.name ?? id,
      recordOnly: sc.recordOnly === true,
      frames: assigned,
      blocked: Object.fromEntries(
        assigned.filter((tf) => blocks[id]?.[tf]).map((tf) => [tf, blocks[id][tf]]),
      ),
      cells: Object.fromEntries(assigned.map((tf) => [tf, cell(id, tf)])),
    });
  }
  for (const list of Object.values(families)) list.sort((a, b) => a.name.localeCompare(b.name));
  return { at: now, hours: Math.round((now - from) / 3_600_000), families };
}

/** Round trip at the taker rate with GST, in basis points: what a market entry and exit cost on Delta India. */
export const SCORE_COST_BPS = 11.8;
export const SCORE_HORIZON_MS = 60 * 60_000;

/**
 * The scorecard: each ETH scanner's entries from the candles held, followed for an hour and charged a
 * round trip. Needs the engine's one-minute candles, so it is served by the engine.
 */
export function ethScoreReport(
  db: Db,
  bars: readonly { time: number; close: number }[],
  now: number,
): ScoreReport {
  const from = bars.length ? bars[0].time : now;
  const signals = db.all<{
    scanner_id: string;
    tf: string;
    side: string | null;
    at: number;
    bar_time: number;
  }>(
    "SELECT scanner_id, tf, side, at, bar_time FROM signals WHERE symbol='ETHUSD' AND kind='entry' AND at>=? AND at<=?",
    from,
    now - SCORE_HORIZON_MS,
  );
  return {
    at: now,
    horizonMin: SCORE_HORIZON_MS / 60_000,
    costBps: SCORE_COST_BPS,
    hours: Math.max(0, Math.round((now - SCORE_HORIZON_MS - from) / 3_600_000)),
    scores: scoreSignals(
      signals.map((s) => ({
        scannerId: s.scanner_id,
        tf: s.tf,
        side: s.side,
        at: s.at,
        // Decision 381: score from the bar close, so a late-arriving record-only signal is not scored late.
        closedAt: TF_SECONDS[s.tf] ? s.bar_time + TF_SECONDS[s.tf] * 1000 : undefined,
      })),
      bars,
      SCORE_HORIZON_MS,
      SCORE_COST_BPS,
    ),
  };
}
