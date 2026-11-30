import type { Db } from '../db.ts';
import { TF_SECONDS } from '../config.ts';
import type { SignalTimeline } from '../../../shared/signalFlow.ts';
const parse = (v: unknown) => {
  try {
    return typeof v === 'string' ? JSON.parse(v) : null;
  } catch {
    return null;
  }
};
/** Bounded indexed joins over the original receipt, decision and fill journals. No backfill or writes. */
export function signalTimeline(db: Db, id: number): SignalTimeline | null {
  if (!Number.isSafeInteger(id) || id < 1) throw Object.assign(Error('Invalid signal id'), { status: 400 });
  const s = db.signalById(id);
  if (!s) return null;
  const i = db.get<any>('SELECT * FROM signal_inbox WHERE signal_id=?', id);
  const context = parse(i?.flow_context);
  const orderContext = parse(i?.order_context);
  const p =
    s.positionId == null
      ? null
      : db.get<any>(
          'SELECT id,status,entry_at,qty,qty_open,policy_id FROM positions WHERE id=? AND bt=0',
          s.positionId,
        );
  const traces = db.all<any>(
    'SELECT id,at,stage,reason FROM decision_trace WHERE signal_id=? AND book=0 ORDER BY id LIMIT 101',
    id,
  );
  const orders = p
    ? db.all<any>(
        'SELECT id,at,reason,qty,price,price_source FROM orders WHERE position_id=? AND bt=0 ORDER BY at,id LIMIT 201',
        p.id,
      )
    : [];
  const first = orders.find((o) => o.reason === 'entry');
  // A reused/held position on an ignored entry or exit is not a fill of this signal.
  const ownEntry =
    s.kind === 'entry' &&
    first &&
    first.at >= s.at &&
    db.get<any>('SELECT signal_id FROM positions WHERE id=?', p.id)?.signal_id === id;
  const closeAt = TF_SECONDS[s.tf] ? s.barTime + TF_SECONDS[s.tf] * 1000 : null;
  const stage = (
    key: string,
    at: number | null | undefined,
    label: string,
    detail: string,
    scheduled = false,
  ): SignalTimeline['stages'][number] => ({
    key,
    at: typeof at === 'number' && Number.isFinite(at) && at >= 0 ? at : null,
    label,
    detail,
    basis: at == null ? 'unavailable' : scheduled ? 'scheduled' : 'recorded',
  });
  const fills = orders
    .filter((o) => ownEntry)
    .slice(0, 200)
    .map((o) => ({
      id: o.id,
      at: o.at,
      reason: o.reason,
      qty: o.qty,
      price: o.price,
      source: o.price_source,
    }));
  return {
    signalId: id,
    scannerId: s.scannerId,
    symbol: s.symbol,
    tf: s.tf,
    kind: s.kind,
    action: s.action,
    positionId: s.positionId,
    origin:
      context?.version === 1 && typeof context.copied === 'boolean'
        ? context.copied
          ? 'copy'
          : 'allocated'
        : 'unknown',
    sourceHash: context?.sourceHash ?? null,
    fingerprint: context?.fingerprint ?? null,
    attempts: i?.attempts ?? null,
    stages: [
      stage(
        'bar-close',
        closeAt,
        'Source bar closes',
        'Scheduled bar boundary; exchange observation time is separate.',
        true,
      ),
      stage(
        'reader',
        context?.readerAt,
        'Reader publishes event',
        'Recorded publication of the closed-bar reading; worker queue/start clocks remain unavailable.',
      ),
      stage(
        'receipt',
        i?.received_at ?? s.at,
        'Signal receipt',
        'Original signal clock. Copied signals retain their source receipt time.',
      ),
      stage(
        'observed',
        i?.observed_at,
        'Account inbox recorded',
        'Actual local acceptance time; unavailable on older receipts.',
      ),
      stage(
        'ready',
        i?.ready_at,
        'Ready for entry selection',
        'First queue submission after depth preparation. This does not certify a fresh or sufficient book.',
      ),
      stage('decision', i?.completed_at, 'Decision journal committed', i?.outcome ?? s.action),
      stage(
        'order-placed',
        orderContext?.placedAt,
        'Pending entry/setup recorded',
        orderContext?.resting
          ? 'Resting order; execution still requires a later valid observation.'
          : 'Pending entry or setup; not a fill.',
      ),
      stage(
        'order-ready',
        orderContext?.readyAt,
        'Pending due-time',
        'Stored due-time, not execution. Setup confirmation and fresh executable observations may still be required.',
        true,
      ),
      stage(
        'order-expiry',
        orderContext?.expiresAt,
        'Resting-order expiry',
        'Scheduled validity boundary, not a cancellation observation.',
        true,
      ),
      stage(
        'first-fill',
        ownEntry ? first.at : null,
        'First entry fill',
        ownEntry
          ? `${first.price_source ?? 'unknown'}; a partial fill is not a full order.`
          : s.kind === 'entry'
            ? 'No attributed entry fill recorded.'
            : 'Not an entry signal.',
      ),
      ...traces
        .slice(0, 100)
        .map((t) => stage(`decision-${t.id}`, t.at, t.stage, t.reason ?? 'Recorded decision event')),
    ],
    fills,
    limits: [
      'Missing stages stay unknown. Historical run logs cannot identify an exact reader completion or scan trigger for this receipt.',
      'Admission completion and order placement are not exchange fills. Funding rows are not fills.',
      ...(s.kind !== 'entry'
        ? [
            'Exit signals do not have a durable fill foreign key; later position fills are not attributed to this signal. Open the position journal.',
          ]
        : []),
      ...(traces.length > 100 || orders.length > 200
        ? ['Timeline truncated; open the trade journal for the full ledger.']
        : []),
      ...(ownEntry && first.price_source === 'limit-candle-model'
        ? ['Candle-model maker fill: tick/queue accuracy remains unverified.']
        : []),
    ],
  };
}
