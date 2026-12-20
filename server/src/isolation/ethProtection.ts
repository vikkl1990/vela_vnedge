import type { AgentDecision } from '../../../shared/ethAgents.ts';
import type { Db } from '../db.ts';
import { RETREAT_GUARD_PROFILE } from '../research/retreatGuardProfile.ts';
import { scannerProfitRules } from '../research/scannerProfitProfiles.ts';

// The entry observer owns the decision. Never infer a guard from candle highs,
// a replay, another profile, or even a different entry on the same position ID.
const { rule } = scannerProfitRules(RETREAT_GUARD_PROFILE);
type Guard = {
  status: string;
  payload: string;
  policy: string;
  source: string;
  qty: number;
  risk: number;
  stop: number;
};
export type Capture = {
  at: number;
  label: string;
  state: 'tracking' | 'confirming' | 'triggered' | 'unverified';
};
export function protectionSample(d: AgentDecision, r: Guard, now: number): Capture | undefined {
  const f = d.fills[0];
  if (!d.position || d.stage !== 'open' || !f || f.reason !== 'entry') return;
  let c;
  try {
    c = JSON.parse(r.payload);
  } catch {
    return;
  }
  if (
    !c ||
    c.scope !== 'paper' ||
    c.book !== 0 ||
    c.symbol !== 'ETHUSD' ||
    c.id !== d.position ||
    c.entryAt !== f.at ||
    c.entryPrice !== f.price ||
    c.scanner !== d.scanner ||
    c.tf !== d.tf ||
    !r.policy ||
    !r.source ||
    c.policyId !== r.policy ||
    c.sourceHash !== r.source ||
    c.qty !== r.qty ||
    f.qty !== r.qty ||
    c.stop !== r.stop ||
    c.risk !== r.risk ||
    c.status !== r.status ||
    !Number.isSafeInteger(c.lastAt) ||
    c.lastAt < f.at ||
    c.lastAt > now
  )
    return;
  const at = c.lastAt;
  const unavailable = (label: string): Capture => ({ at, label, state: 'unverified' });
  if (r.status === 'unverified')
    return unavailable(
      c.reason === 'Observer restarted before continuous comparison completed'
        ? 'Interrupted by restart'
        : c.reason === 'Executable depth gap exceeds three seconds'
          ? 'Depth gap over 3s'
          : c.reason === 'Exposure or policy changed'
            ? 'Exposure or policy changed'
            : 'Evidence incomplete',
    );
  if (d.open !== r.qty || !['watching', 'triggered'].includes(r.status)) return;
  // Snapshots are persisted every ten seconds. Never extrapolate a live
  // confirmation count or display an old observation as a current price.
  if (r.status === 'watching' && now - at > 12000) return unavailable('Stale sample');
  if (
    c.continuityVersion !== 1 ||
    c.depthGapSince !== null ||
    c.lastExecutableAt !== at ||
    !Number.isFinite(c.maxDepthGapMs) ||
    c.maxDepthGapMs > 3000 ||
    c.maxDepthGapMs < 0 ||
    !Number.isFinite(c.peakR) ||
    !Number.isFinite(c.retreat?.previousR) ||
    c.peakR < c.retreat.previousR
  )
    return unavailable('Waiting for verified depth');
  const n = c.retreat.confirmations;
  if (!Number.isSafeInteger(n) || n < 0) return;
  const base = 'Peak ' + c.peakR.toFixed(3) + 'R · net ' + c.retreat.previousR.toFixed(3) + 'R';
  const p = RETREAT_GUARD_PROFILE;
  const confirming =
    c.adverseSince !== null &&
    Number.isSafeInteger(c.adverseSince) &&
    c.adverseSince >= f.at &&
    c.adverseSince <= at &&
    n > 0 &&
    c.peakR >= p.minPeakR &&
    c.peakR < 0.5;
  if (r.status === 'triggered') {
    if (!confirming || n < p.distinctBooks || at - c.adverseSince < p.confirmMs) return;
    return { at, state: 'triggered', label: base + ' · research trigger only' };
  }
  if (confirming)
    return {
      at,
      state: 'confirming',
      label: base + ' · ' + n + ' books · ' + ((at - c.adverseSince) / 1000).toFixed(1) + 's',
    };
  return {
    at,
    state: 'tracking',
    label:
      base +
      (c.peakR >= 0.5
        ? ' · outside retreat range'
        : c.peakR < p.minPeakR
          ? ' · below ' + p.minPeakR + 'R'
          : ' · awaiting confirmation'),
  };
}

export function openProtection(db: Db, decisions: AgentDecision[], now: number) {
  const result = new Map<number, Capture>();
  if (!db.readOnly) return result;
  const open = decisions.filter((d) => d.stage === 'open' && d.position && d.fills[0]?.reason === 'entry');
  if (
    !open.length ||
    !db.get("SELECT 1 FROM sqlite_master WHERE name='advisory_intrabar_cohort' AND type='table'")
  )
    return result;
  for (const d of open) {
    const r = db.get<Guard>(
      `SELECT c.status,c.payload,p.qty,p.policy_id policy,t.source_hash source,p.sl_original stop,p.risk_amount risk
      FROM advisory_intrabar_cohort c JOIN positions p ON p.id=c.position_id AND p.entry_at=c.entry_at
      JOIN trade_policies t ON t.id=p.policy_id
      WHERE c.rule=? AND c.position_id=? AND c.entry_at=? AND c.promotion_eligible=0
        AND p.bt=0 AND p.symbol='ETHUSD' AND p.status='open' AND p.signal_id=? AND p.policy_adopted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM evidence_flags f WHERE f.position_id=p.id AND f.entry_at=p.entry_at AND f.status='quarantined')
        AND NOT EXISTS (SELECT 1 FROM execution_accounting a WHERE a.position_id=p.id AND a.state!='complete')`,
      rule,
      d.position,
      d.fills[0].at,
      d.id,
    );
    if (r) {
      const sample = protectionSample(d, r, now);
      if (sample) result.set(d.position!, sample);
    }
  }
  return result;
}
