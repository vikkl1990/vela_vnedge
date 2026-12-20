import type { AgentDecision, AgentStudy, AgentComparison } from '../../../shared/ethAgents.ts';
import type { Db } from '../db.ts';
import { AGENT_VERSION, PREVIOUS_VERSION, comparisons, type Evaluation } from '../research/ethAgentPolicy.ts';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';

export function attachCalls(db: Db, decisions: AgentDecision[], now: number) {
  if (
    !db.readOnly ||
    !decisions.length ||
    !db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='eth_agent_calls'")
  )
    return;
  const byId = new Map(decisions.map((d) => [d.id, d]));
  const rows = db.all<{
    id: number;
    tf: string;
    scanner: string;
    side: string;
    at: number;
    recorded: number;
    eligible: number;
    snapshot: string;
    version: string;
    exitReason: string | null;
    exitAt: number | null;
  }>(
    `SELECT c.signal_id id,c.tf,c.scanner,c.side,c.at,c.recorded,c.eligible,c.snapshot,c.version, CASE WHEN json_valid(x.snapshot) THEN json_extract(x.snapshot,'$.review.exitReason') END exitReason,
    CASE WHEN x.recorded<=? AND x.at>=p.entry_at AND x.at<=x.recorded AND (p.exit_at IS NULL OR x.at<p.exit_at)
      AND x.entry_at=p.entry_at AND x.position_id=p.id AND x.policy=p.policy_id AND x.source=c.source THEN x.at END exitAt
    FROM eth_agent_calls c JOIN signals s ON s.id=c.signal_id
    LEFT JOIN positions p ON p.id=s.position_id AND p.signal_id=c.signal_id AND p.bt=0 AND p.symbol='ETHUSD'
    LEFT JOIN eth_agent_calls x ON x.signal_id=c.signal_id AND x.version=c.version AND x.leg='exit'
    WHERE c.leg='entry' AND c.version in (?,?) AND c.signal_id IN (${decisions.map(() => '?').join(',')})
    AND (p.id IS NULL OR (p.policy_id=c.policy AND p.entry_at>=c.recorded AND p.policy_adopted_at IS NULL))`,
    now,
    AGENT_VERSION,
    PREVIOUS_VERSION,
    ...byId.keys(),
  );
  for (const r of rows) {
    const d = byId.get(r.id);
    if (
      !d ||
      r.at < d.at ||
      r.at > r.recorded ||
      r.recorded > now ||
      r.tf !== d.tf ||
      r.scanner !== d.scanner ||
      r.side !== d.side
    )
      continue;
    try {
      const { review: v }: { review: Evaluation } = JSON.parse(r.snapshot);
      if (
        v.version !== r.version ||
        v.at !== r.at ||
        !Array.isArray(v.chief.frames) ||
        !Array.isArray(v.chief.signals) ||
        !v.chief.frames.every((f) => typeof f === 'string') ||
        !v.chief.signals.every(Number.isSafeInteger)
      )
        continue;
      if (r.version === PREVIOUS_VERSION && d.review?.indicators !== undefined) continue;
      const i = v.indicators;
      if (
        i &&
        (!i.signal ||
          !i.context ||
          i.signal.tf !== d.tf ||
          !['continuation', 'reversal', 'wait'].includes(i.setup) ||
          typeof i.reason !== 'string' ||
          [i.signal, i.context].some(
            (f) =>
              ![f.rsi, f.vwap, f.ema8, f.ema21, f.relativeVolume, f.closedAt, f.receivedAt].every(
                Number.isFinite,
              ) ||
              f.receivedAt >= v.at ||
              f.closedAt > f.receivedAt,
          ) ||
          (i.history && (!Number.isFinite(i.history.meanR) || i.history.through >= v.at)))
      )
        continue;
      d.review = {
        ...(r.version === AGENT_VERSION
          ? { indicators: i ?? null, weakHistory: v.weakHistory === true }
          : {}),
        ...(r.exitAt && r.exitReason === 'protect' ? { exitReason: 'protect' as const } : {}),
        at: v.at,
        opposed: v.chief.opposed,
        against: v.chief.against,
        support: v.chief.with,
        frames: v.chief.frames,
        sideIds: v.chief.signals,
        flow: v.market?.flow ?? null,
        depth: v.context?.depth ?? null,
        drop: v.context?.drop ?? null,
        sniper: v.sniper,
        eligible: r.eligible === 1,
        ...(r.exitAt && d.position && d.stage !== 'unverified' ? { exitAt: r.exitAt } : {}),
      };
    } catch {
      /* A damaged capture cannot change or hide the ledger. */
    }
  }
}

const arms = comparisons;
function comparison(rows: AgentComparison[]) {
  assert(Array.isArray(rows) && rows.length === arms.length);
  return rows.map((r, i) => {
    const {
      arm,
      total,
      paired,
      available,
      actual,
      candidate,
      stressDelta,
      avoided,
      green,
      cut,
      lost,
      skipped,
      early,
    } = r;
    assert(
      arm === arms[i] &&
        [total, paired, available, avoided, green, cut, lost, skipped, early].every(
          (n) => Number.isSafeInteger(n) && n >= 0 && n <= total,
        ),
    );
    assert(
      available <= paired &&
        green <= avoided &&
        avoided <= paired &&
        lost <= cut &&
        cut <= paired &&
        skipped + early <= paired &&
        [actual, candidate, stressDelta].every(Number.isFinite),
    );
    return {
      arm,
      total,
      paired,
      available,
      actual,
      candidate,
      stressDelta,
      avoided,
      green,
      cut,
      lost,
      skipped,
      early,
    };
  });
}
export function loadAgentStudies(dataDir: string) {
  const result = new Map<string, AgentStudy>();
  const path = join(dataDir, 'eth-agent-study.json');
  try {
    assert(statSync(path).size < 1024 * 1024);
    const { version, promotionEligible, through, cut, scopes } = JSON.parse(readFileSync(path, 'utf8'));
    assert(
      version === AGENT_VERSION &&
        promotionEligible === false &&
        Number.isSafeInteger(through) &&
        Number.isSafeInteger(cut) &&
        cut > 0 &&
        cut < through &&
        through <= Date.now(),
    );
    for (const key of Object.keys(scopes)) {
      assert(/^(1|3|5|15|30)m\/[a-z0-9-]{0,120}$/.test(key));
      const { all, later } = scopes[key];
      result.set(key, { through, cut, all: comparison(all), later: comparison(later) });
    }
  } catch {
    result.clear();
  }
  return result;
}
