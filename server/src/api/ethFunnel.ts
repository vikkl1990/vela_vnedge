import type { Db } from '../db.ts';
import {
  FUNNEL_STAGES,
  funnelReason,
  funnelStage,
  type FunnelReport,
  type FunnelStage,
} from '../../../shared/ethFunnel.ts';

/**
 * Decision 386: the ETH desk's funnel over a window, read from the signals the engine recorded and the
 * actions it wrote beside them. Read-only.
 */
export function ethFunnelReport(
  db: Db,
  frames: readonly string[],
  from: number,
  to: number,
  now: number,
): FunnelReport {
  const rows = db.all<{ scanner_id: string; tf: string; action: string | null; position_id: number | null }>(
    "SELECT scanner_id, tf, action, position_id FROM signals WHERE symbol='ETHUSD' AND kind='entry' AND at>=? AND at<=?",
    from,
    to,
  );
  const stages = Object.fromEntries(FUNNEL_STAGES.map((s) => [s, 0])) as Record<FunnelStage, number>;
  const byFrame = new Map(frames.map((tf) => [tf, { tf, collected: 0, eligible: 0, opened: 0 }]));
  const reasons = new Map<string, { reason: string; stage: FunnelStage; signals: number }>();
  const opened: number[] = [];
  for (const r of rows) {
    const stage = funnelStage(r.action);
    stages[stage]++;
    const f = byFrame.get(r.tf);
    if (f) {
      f.collected++;
      if (stage !== 'record-only') f.eligible++;
      if (stage === 'opened') f.opened++;
    }
    if (stage === 'opened') {
      if (r.position_id) opened.push(r.position_id);
    } else if (stage !== 'record-only' && stage !== 'waiting') {
      const reason = funnelReason(r.action ?? '');
      const cur = reasons.get(reason) ?? { reason, stage, signals: 0 };
      cur.signals++;
      reasons.set(reason, cur);
    }
  }
  const entries = { resting: 0, market: 0, unknown: stages.opened - opened.length };
  for (let i = 0; i < opened.length; i += 400) {
    const ids = opened.slice(i, i + 400);
    const found = new Set<number>();
    for (const p of db.all<{ id: number; fills: string }>(
      `SELECT id, fills FROM positions WHERE id IN (${ids.map(() => '?').join(',')})`,
      ...ids,
    )) {
      found.add(p.id);
      let liquidity: string | undefined;
      try {
        liquidity = (JSON.parse(p.fills).fills as Array<{ reason: string; liquidity?: string }>).find(
          (f) => f.reason === 'entry',
        )?.liquidity;
      } catch {
        /* an unreadable record is counted as unknown below */
      }
      if (liquidity === 'maker') entries.resting++;
      else if (liquidity === 'taker') entries.market++;
      else entries.unknown++;
    }
    entries.unknown += ids.filter((id) => !found.has(id)).length;
  }
  return {
    at: now,
    from,
    to,
    collected: rows.length,
    scanners: new Set(rows.map((r) => r.scanner_id)).size,
    eligible: rows.length - stages['record-only'],
    stages,
    frames: [...byFrame.values()],
    reasons: [...reasons.values()].sort((a, b) => b.signals - a.signals).slice(0, 12),
    entries,
  };
}
