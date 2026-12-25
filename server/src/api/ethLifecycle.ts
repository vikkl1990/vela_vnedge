import type { EthLifecycle, EthLifecycleRow } from '../../../shared/ethLifecycle.ts';
import { TF_SECONDS } from '../config.ts';
import type { Db } from '../db.ts';
import { ETH_STRAT } from '../scanners/ethStrat.ts';

type Decision = Pick<
  EthLifecycleRow,
  'id' | 'at' | 'scannerId' | 'scannerName' | 'side' | 'kind' | 'label' | 'message' | 'action' | 'positionId'
> & {
  barTime: number;
  status: string | null;
  realized: number;
  fees: number;
  exiting: number;
  qty: number;
};

function stratMessage(s: Decision) {
  if (s.scannerId !== ETH_STRAT) return;
  try {
    const a = JSON.parse(s.message);
    if (a?.ind === 'STRAT' && a.v === '1.9.0' && a.sym === 'ETHUSD' && typeof a.action === 'string') return a;
  } catch {
    /* Keep the original decision without inferring a pattern. */
  }
}

// Read only the selected frame. Resolve a setup from its originating candle,
// and an execution from the two-way signal/position link and order IDs.
export function ethLifecycle(db: Db, tf: string, scanner?: string, now = Date.now()): EthLifecycle {
  const span = TF_SECONDS[tf] * 1000;
  const decisions = db.all<Decision>(
    `
 SELECT s.id,s.at,s.bar_time barTime,s.scanner_id scannerId,s.scanner_name scannerName,
 s.kind,s.side,s.label,substr(s.message,1,2048) message,s.action,p.id positionId,p.status,
 p.realized_pnl realized,p.fees,p.qty,
 EXISTS(SELECT 1 FROM paper_exit_intents i WHERE i.position_id=p.id AND i.book=0 AND i.status IN ('waiting','partial')) exiting
 FROM signals s LEFT JOIN positions p ON p.id=s.position_id AND p.signal_id=s.id AND p.bt=0
   AND p.scanner_id=s.scanner_id AND p.tf=s.tf AND p.symbol=s.symbol AND p.side=s.side AND s.kind='entry'
 WHERE s.symbol='ETHUSD' AND s.tf=? AND s.at BETWEEN ? AND ? ${scanner ? 'AND s.scanner_id=?' : ''}
 AND (s.kind='entry' OR (s.kind='info' AND (s.scanner_id=? OR s.label LIKE 'Author entry rejected:%' OR s.message LIKE 'ETH Paper %blocked%')))
 ORDER BY s.at DESC,s.id DESC LIMIT 160`,
    tf,
    now - 86400000,
    now,
    ...(scanner ? [scanner] : []),
    ETH_STRAT,
  );
  const rows: EthLifecycleRow[] = [];
  const armed = new Map<number, NonNullable<EthLifecycleRow['setup']> & { side: string; until: number }>();
  for (const s of decisions.reverse()) {
    const a = stratMessage(s);
    const direction = a?.action?.endsWith('_bull') ? 'long' : a?.action?.endsWith('_bear') ? 'short' : null;
    const setupAt = a?.setupTime;
    if (s.kind === 'info' && direction && /^setup_/.test(a.action)) {
      if (
        setupAt === s.barTime &&
        s.at >= s.barTime + span &&
        s.at < s.barTime + 2 * span &&
        Number.isInteger(a.expiryBars) &&
        a.expiryBars >= 1 &&
        a.expiryBars <= 20 &&
        [a.trig, a.stop].every((x) => Number.isFinite(x) && x > 0) &&
        (direction === 'long' ? a.trig > a.stop : a.stop > a.trig)
      )
        armed.set(setupAt, {
          id: s.id,
          at: s.at,
          trigger: a.trig,
          stop: a.stop,
          side: direction,
          until: setupAt + span * a.expiryBars,
        });
      continue;
    }
    const end = a?.action === 'setup_end';
    const trigger = direction && /^trigger_/.test(a.action) && (!s.side || s.side === direction);
    if (
      s.kind === 'info' &&
      !end &&
      !trigger &&
      !s.label.startsWith('Author entry rejected:') &&
      !s.message.includes('invalid structural stop')
    )
      continue;
    const origin = end || trigger ? armed.get(setupAt) : undefined;
    const setup =
      origin && setupAt < s.barTime && s.barTime <= origin.until && (end || direction === origin.side)
        ? { id: origin.id, at: origin.at, trigger: origin.trigger, stop: origin.stop }
        : undefined;
    if (setup) armed.delete(setupAt);
    const { id, at, scannerId, scannerName, kind, label, message, action, positionId } = s;
    const stage =
      kind === 'info'
        ? end
          ? 'ended'
          : 'blocked'
        : s.status === 'open'
          ? s.exiting
            ? 'exiting'
            : 'open'
          : s.status === 'pending'
            ? 'pending'
            : s.status === 'closed'
              ? 'closed'
              : s.status === 'cancelled'
                ? 'cancelled'
                : /^(rejected|ignored|blocked|gated)/.test(action)
                  ? 'blocked'
                  : 'unconfirmed';
    rows.push({
      id,
      at,
      scannerId,
      scannerName,
      kind,
      side: s.side ?? direction ?? origin?.side ?? null,
      label,
      message,
      action,
      positionId,
      stage,
      setup,
      fills: [],
      net: null,
    });
  }
  const recent = rows.reverse().slice(0, 40);
  const linked = new Map(recent.filter((s) => s.positionId !== null).map((s) => [s.positionId!, s]));
  if (linked.size) {
    const fills = db.all<EthLifecycleRow['fills'][number] & { positionId: number }>(
      `
   SELECT o.position_id positionId,o.id,o.at,o.reason,o.price,o.qty,
    CASE WHEN NOT EXISTS (SELECT 1 FROM execution_accounting a WHERE a.source_order_id=o.id AND a.state!='complete') THEN o.fee END fee,
    e.source receipt
   FROM orders o JOIN positions p ON p.id=o.position_id AND p.bt=o.bt AND p.symbol=o.symbol AND p.scanner_id=o.scanner_id
   LEFT JOIN entry_fill_evidence e ON o.reason='entry' AND e.position_id=p.id AND e.order_id=o.id AND e.book=o.bt AND e.qty=o.qty AND e.price=o.price
   WHERE o.bt=0 AND o.symbol='ETHUSD' AND o.qty>0 AND o.price>0 AND o.at<=? AND p.tf=? AND
    o.position_id IN (${Array(linked.size).fill('?').join(',')})
   ORDER BY o.at,o.id`,
      now,
      tf,
      ...linked.keys(),
    );
    for (const { positionId, ...fill } of fills) linked.get(positionId)?.fills.push(fill);
    for (const s of decisions) {
      if (!s.positionId) continue;
      const row = linked.get(s.positionId);
      if (!row || row.stage !== 'closed' || row.fills.some((f) => f.fee === null)) continue;
      const qty = (entry: boolean) =>
        row.fills.reduce((sum, f) => sum + ((f.reason === 'entry') === entry ? f.qty : 0), 0);
      if (s.qty > 0 && qty(true) === s.qty && qty(false) === s.qty) row.net = s.realized - s.fees;
    }
  }
  return { at: now, tf, rows: recent, omitted: rows.length - recent.length, more: decisions.length >= 160 };
}
