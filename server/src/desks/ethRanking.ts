import { ETH_FRAMES } from '../../../shared/ethFrames.ts';
import type { AgentDecision } from '../../../shared/ethAgents.ts';
import { windows } from '../research/ethIndicators.ts';
/** The five frames the stored comparison studies were run on. */
export const studyLanes = ['1m', '3m', '5m', '15m', '30m'] as const;
/** Every frame the desk trades. */
export const lanes: readonly string[] = ETH_FRAMES;
export const blocked = (d: Pick<AgentDecision, 'action'>) => /^rejected:.*(margin|leverage)/.test(d.action);
type Reading = Pick<AgentDecision, 'scanner' | 'tf' | 'side' | 'review' | 'at' | 'price' | 'stop'>;
const valid = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
// All inputs are from the sealed entry observation. No ledger outcome, fee,
// cash balance, later frame, or retroactive agent exit is visible here.
export function rank(d: Reading) {
  const v = d.review,
    i = v?.indicators;
  const dir = d.side === 'long' ? 1 : -1;
  const reasons: string[] = [];
  const missing = (why: string) => ({
    points: null,
    regime: 'Unknown',
    reasons: [why],
    plan: 'Scanner' as const,
  });
  if (!lanes.some((x) => d.tf === x) || d.scanner.includes('machine-learning-rsi'))
    return missing('Unavailable scanner');
  if (!valid(d.stop) || !valid(d.price) || !(d.stop > 0 && dir * (d.price - d.stop) > 0))
    return missing('Invalid stop');
  if (
    !v ||
    !i ||
    !Number.isSafeInteger(v.at) ||
    v.at < d.at ||
    i.signal?.tf !== d.tf ||
    i.context?.tf !== windows.get(d.tf) ||
    !['reversal', 'continuation', 'wait'].includes(i.setup) ||
    [i.signal, i.context].some(
      (f) =>
        f.seeded ||
        !Number.isSafeInteger(f.closedAt) ||
        !Number.isSafeInteger(f.receivedAt) ||
        f.closedAt > f.receivedAt ||
        f.receivedAt >= v.at ||
        ![f.ema8, f.ema21, f.rsi, f.previousRsi, f.close, f.vwap, f.relativeVolume].every(valid),
    ) ||
    (i.history && i.history.through >= v.at)
  )
    return missing('No complete decision frames');
  if (!valid(v.flow) || Math.abs(v.flow) > 1 || !valid(v.depth) || Math.abs(v.depth) > 1)
    return missing('Missing depth or trade flow');
  const f = i.signal,
    h = i.context;
  const trend = dir * (h.ema8 - h.ema21) > 0 && dir * (h.close - h.vwap) > 0;
  const impulse = dir * (f.rsi - f.previousRsi) > 0 && f.relativeVolume >= 1;
  const flow = dir * v.flow > 0,
    depth = dir * v.depth > 0;
  if (i.setup !== 'wait') reasons.push(i.setup === 'reversal' ? 'Reversal' : 'Continuation');
  if (trend) reasons.push(h.tf + ' trend');
  if (impulse) reasons.push('Volume and RSI');
  if (flow) reasons.push('Trade flow');
  if (depth) reasons.push('Book support');
  if (v.support > v.against && !v.opposed) reasons.push('Peer support');
  const points = reasons.length;
  if (v.sniper || v.opposed || v.weakHistory)
    reasons.push(v.sniper ? 'Adverse flow' : v.opposed ? 'Conflicting frames' : 'Weak prior sample');
  const plan =
    points >= 4 && !v.opposed && !v.sniper && !v.weakHistory
      ? 'First book'
      : i.setup === 'reversal'
        ? 'Reclaim'
        : 'Pullback';
  return {
    points,
    regime: trend ? 'Aligned' : dir * (h.ema8 - h.ema21) < 0 ? 'Opposed' : 'Mixed',
    reasons,
    plan,
  };
}
export function priority(a: ReturnType<typeof rank>, b: ReturnType<typeof rank>) {
  return (
    Number(b.plan === 'First book') - Number(a.plan === 'First book') || (b.points ?? -1) - (a.points ?? -1)
  );
}
export function queue(ds: AgentDecision[], at: number) {
  const rows = ds
    .filter((x) => x.at <= at && (!x.review || x.review.at <= at))
    .map((x) => {
      const verdict = rank(x);
      const close = x.review?.indicators?.signal.closedAt;
      return { ...x, verdict, close, capacity: blocked(x) };
    });
  // Display groups refer to a shared candle boundary, never simultaneous fills.
  const opened = new Set(
    rows.filter((x) => x.fills.length && x.stage !== 'unverified' && x.close).map((x) => x.close),
  );
  const ordered = rows.sort(
    (a, b) => (b.close ?? b.at) - (a.close ?? a.at) || priority(a.verdict, b.verdict) || a.id - b.id,
  );
  // An active 1m lane must not evict the most recent 30m receipt or either side's open positions.
  const counts = new Map<string, number>();
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (row.stage === 'unverified' || !row.fills.length) continue;
    const prev = latest.get(row.tf);
    if (!prev || row.fills.at(-1)!.at > prev.fills.at(-1)!.at) latest.set(row.tf, row);
  }
  const visible = ordered.filter((x) => {
    const count = counts.get(x.tf) ?? 0;
    counts.set(x.tf, count + 1);
    return count < 16 || latest.get(x.tf) === x || ['open', 'exiting', 'pending'].includes(x.stage);
  });
  return {
    total: ordered.length,
    capacity: ordered.filter((x) => x.capacity).length,
    overlap: ordered.filter((x) => x.capacity && x.close && opened.has(x.close)).length,
    rows: visible.map(({ review, ...r }) => ({
      ...r,
      exitWatch: review?.exitReason ?? null,
      observed: review?.at ?? null,
      flow: review?.flow ?? null,
      depth: review?.depth ?? null,
    })),
  };
}
