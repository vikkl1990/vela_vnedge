import type { Db } from '../db.ts';

import { PEAK_BASIS, type PeakCapture } from '../../../shared/peakCapture.ts';
export type { PeakCapture } from '../../../shared/peakCapture.ts';

/** Reporting only. Marked P&L includes costs already incurred, not a hypothetical closing fee.
 * Sparse observations cannot establish the continuous, executable peak. Never use legacy peak_r:
 * its writers mix stop-distance price R and net P&L / modeled dollar risk.
 */
export function peakCapture(db: Db, id: number): PeakCapture {
  const empty = (reason: string): PeakCapture => ({
    basis: PEAK_BASIS,
    coverage: 'unavailable',
    reason,
    peakR: null,
    peakAt: null,
    netR: null,
    givebackR: null,
    kept: null,
  });
  const p = db.get<{
    status: string;
    entry_at: number;
    exit_at: number;
    risk_amount: number;
    realized_pnl: number;
    fees: number;
    fills: string | null;
    qty: number;
    entry_price: number;
    bound: number;
    accounting_pending: number;
    policy_id: string | null;
    policy_adopted_at: number | null;
  }>(
    `SELECT status,entry_at,exit_at,risk_amount,realized_pnl,fees,fills,qty,entry_price,policy_id,policy_adopted_at,
    EXISTS(SELECT 1 FROM trade_policies t WHERE t.id=p.policy_id) bound,
    EXISTS(SELECT 1 FROM execution_accounting a WHERE a.position_id=p.id AND a.state!='complete') accounting_pending
    FROM positions p WHERE id=?`,
    id,
  );
  if (!p || p.status !== 'closed') return empty('Closed trade required');
  if (
    ![p.entry_at, p.exit_at, p.risk_amount, p.realized_pnl, p.fees, p.qty].every(Number.isFinite) ||
    p.exit_at <= p.entry_at ||
    p.risk_amount <= 0 ||
    p.qty <= 0
  )
    return empty('Invalid time or risk basis');
  if (!p.policy_id || !p.bound || p.policy_adopted_at != null) return empty('Unbound or adopted risk basis');
  if (p.accounting_pending) return empty('Execution accounting incomplete');
  try {
    const meta = JSON.parse(p.fills ?? 'null');
    const fills = Array.isArray(meta) ? meta : meta?.fills;
    const entries = Array.isArray(fills) ? fills.filter((f: { reason: string }) => f.reason === 'entry') : [];
    if (
      meta?.basket ||
      entries.length !== 1 ||
      entries[0].qty !== p.qty ||
      entries[0].at !== p.entry_at ||
      !Number.isFinite(entries[0].price) ||
      entries[0].price !== p.entry_price
    )
      return empty('Multiple, partial or unverifiable entry basis');
  } catch {
    return empty('Invalid fill history');
  }
  // Descending R index bounds work per position instead of scanning every path on each refresh.
  const sample = db.get<{ at: number; r: number }>(
    'SELECT at,r FROM position_path WHERE position_id=? AND at>=? AND at<? AND r BETWEEN -1e100 AND 1e100 ORDER BY r DESC,at LIMIT 1',
    id,
    p.entry_at,
    p.exit_at,
  );
  if (!sample) return empty('No pre-close marked observations');
  const netR = (p.realized_pnl - p.fees) / p.risk_amount;
  if (!Number.isFinite(netR)) return empty('Invalid final return');
  // Final realized cash is another observed endpoint. Never claim a peak below the final result.
  const peakR = Math.max(sample.r, netR);
  return {
    basis: PEAK_BASIS,
    coverage: 'sampled',
    reason: null,
    peakR,
    peakAt: netR > sample.r ? p.exit_at : sample.at,
    netR,
    givebackR: peakR - netR,
    kept: peakR > 0 ? netR / peakR : null,
  };
}
