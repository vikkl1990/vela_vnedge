import type { PaperConfig } from '../config.ts';
import type { Position } from './logic.ts';

/**
 * The longest a position may stay open, and the exit reason when it reaches it.
 * An execution plan's own limit counts from the entry and comes first. Otherwise the ETH desk's
 * window stop (decision 374) counts from the opening the Scalper Offer window is measured from,
 * so a stop set inside that window closes with the closing fee waived.
 */
export function holdLimit(
  pos: Pick<Position, 'entryAt' | 'openedAt' | 'executionPlan'>,
  cfg: Pick<PaperConfig, 'ethScannerPaper'>,
): { ms: number; from: number; reason: 'plan_time' | 'window_time' } | null {
  const plan = pos.executionPlan?.maxHoldMinutes;
  if (plan) return { ms: plan * 60_000, from: pos.entryAt, reason: 'plan_time' };
  const window = cfg.ethScannerPaper?.windowStopMinutes;
  return window ? { ms: window * 60_000, from: pos.openedAt ?? pos.entryAt, reason: 'window_time' } : null;
}
