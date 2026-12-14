import type { App } from '../app.ts';
import { tradeDiagnostics } from '../analytics/tradeDiagnostics.ts';
import { ETH_SCANNER_PAPER_FRAMES } from '../config.ts';
import { willyContract } from '../scanners/willyContracts.ts';
import { commissionRatePct, offerEffectiveFrom, offerStatus } from '../paper/costs.ts';
import type { Fill } from '../paper/logic.ts';
import { withProductFees } from '../paper/productFees.ts';
import { gatedSignalPage } from '../evidence/gatedSignals.ts';
import type { RouteAdder } from './extensions.ts';

const DAY = 86_400_000;
const IST = 330 * 60_000;
const SYMBOL = 'ETHUSD';
const PAGE_ROWS = 200;

function required(condition: unknown, message: string, status = 400): asserts condition {
  if (!condition) throw Object.assign(new Error(message), { status });
}

function reportWindow(app: App, params: URLSearchParams) {
  required(app.ethScalpingOnly, 'ETH scalping profile is required', 409);
  const now = Date.now();
  const date = params.get('date') ?? new Date(now + IST).toISOString().slice(0, 10);
  const from = Date.parse(date + 'T00:00:00+05:30');
  required(
    /^\d{4}-\d{2}-\d{2}$/.test(date) &&
      Number.isFinite(from) &&
      new Date(from + IST).toISOString().slice(0, 10) === date &&
      from <= now,
    'Choose a valid trading date in IST',
  );
  const tf = params.get('tf');
  required(tf === null || ETH_SCANNER_PAPER_FRAMES.includes(tf), 'Choose an ETH scalping timeframe');
  const frames = tf ? [tf] : ETH_SCANNER_PAPER_FRAMES;
  const scanner = params.get('scanner') || undefined;
  return { from, to: from + DAY, tf, frames, scanner };
}

export function ethPaperReportRoutes(add: RouteAdder, app: App) {
  add('GET', '/api/paper/eth/market', () => {
    required(app.ethScalpingOnly, 'ETH scalping profile is required', 409);
    return {
      at: Date.now(),
      frames: ETH_SCANNER_PAPER_FRAMES.map((tf) => ({
        tf,
        bars: app.candles.get(SYMBOL, tf, { limit: tf === '15m' ? 96 : 48, closedOnly: true }),
      })),
    };
  });

  add('GET', '/api/paper/eth/depth', () => {
    required(app.ethScalpingOnly, 'ETH scalping profile is required', 409);
    const at = Date.now();
    return { at, book: app.depthRecorder.displayedLevels(SYMBOL, at) };
  });

  add('GET', '/api/paper/eth/allocations', () => {
    required(app.ethScalpingOnly, 'ETH scalping profile is required', 409);
    const rows = Object.entries(app.config.get().scanners).flatMap(([scannerId, allocation]) => {
      const contract = willyContract(scannerId);
      if (!contract || !allocation.enabled || allocation.hidden) return [];
      const loaded = app.registry.get(scannerId);
      const scheduled = !!loaded && app.scanners.isActive(loaded);
      const held = !scheduled ? (app.scanners.health.row(scannerId)?.reason ?? loaded?.reason ?? null) : null;
      return (allocation.pairs ?? [])
        .filter((p) => p.symbol === SYMBOL && ETH_SCANNER_PAPER_FRAMES.includes(p.tf))
        .map((p) => ({
          scannerId,
          name: contract.name,
          tf: p.tf,
          scheduled,
          held,
          paused: app.risk.ethScannerEntriesPaused(scannerId, p.tf),
        }));
    });
    return { rows: rows.sort((a, b) => a.name.localeCompare(b.name) || a.tf.localeCompare(b.tf)) };
  });

  add('GET', '/api/paper/eth/decisions', (_params, url) => {
    const range = reportWindow(app, url.searchParams);
    required(range.tf, 'A timeframe is required for scanner decisions');
    const rejectedOnly = url.searchParams.get('outcome') === 'rejected';
    const rows = app.db.signals({
      symbol: SYMBOL,
      tf: range.tf,
      scanner: range.scanner,
      since: range.from,
      until: range.to,
      rejectedOnly,
      ...(rejectedOnly ? { kind: 'entry' } : {}),
      limit: PAGE_ROWS + 1,
    });
    return { rows: rows.slice(0, PAGE_ROWS), truncated: rows.length > PAGE_ROWS };
  });

  add('GET', '/api/paper/eth/gates', (_params, url) => {
    const range = reportWindow(app, url.searchParams);
    required(range.tf, 'A timeframe is required for gate receipts');
    const query = new URLSearchParams({
      book: 'paper',
      symbol: SYMBOL,
      tf: range.tf,
      limit: String(PAGE_ROWS + 1),
      since: String(range.from),
      until: String(range.to),
    });
    if (range.scanner) query.set('scannerId', range.scanner);
    const { rows } = gatedSignalPage(app.db, query);
    return {
      rows: rows.slice(0, PAGE_ROWS).map((r) => ({
        id: r.id,
        at: r.at,
        scannerId: r.scanner_id,
        tf: r.tf,
        side: r.side,
        stage: r.stage,
        reason: r.reason,
        signalId: r.signal_id,
      })),
      truncated: rows.length > PAGE_ROWS,
    };
  });

  add('GET', '/api/paper/eth/fees', () => {
    required(app.ethScalpingOnly, 'ETH scalping profile is required', 409);
    const cfg = app.config.get();
    const paper = app.paper.offerConfigFor?.(cfg.paper) ?? cfg.paper;
    const product = app.paper.marketFeesFor?.(SYMBOL);
    const fees = withProductFees(paper, product, SYMBOL);
    const offer = fees.scalperOffer;
    const liquidation = cfg.ethScannerPaper?.liquidationFeePct ?? null;
    return {
      source: product ? 'delta-product' : 'configured-fallback',
      makerPct: fees.makerFeeRatePct,
      takerPct: fees.feeRatePct,
      taxPct: fees.feeTaxPct ?? 0,
      makerWithTaxPct: commissionRatePct(fees, true),
      takerWithTaxPct: commissionRatePct(fees),
      liquidationPct: liquidation,
      liquidationWithTaxPct:
        liquidation === null ? null : commissionRatePct({ ...fees, feeRatePct: liquidation }),
      offer: offerStatus(fees),
      offerEffectiveFrom: offerEffectiveFrom(fees) ?? null,
      windowMinutes: offer
        ? offer.majors.includes(SYMBOL)
          ? offer.majorsMinutes
          : offer.othersMinutes
        : null,
    };
  });

  add('GET', '/api/paper/eth/fills', (_params, url) => {
    const range = reportWindow(app, url.searchParams);
    const rows = app.db.all<
      { id: number; positionId: number; positionFills: string } & Record<string, unknown>
    >(
      `SELECT o.id,o.at,o.position_id positionId,o.scanner_id scannerId,p.scanner_name scannerName,
        p.tf,p.status positionStatus,p.fills positionFills,o.side,o.qty,o.price,o.fee,o.reason,o.price_source priceSource,
        o.price * o.qty * p.contract_value notional,
        e.source entryEvidence,e.role,
        EXISTS(SELECT 1 FROM execution_accounting a WHERE a.source_order_id=o.id AND a.state!='complete') accountingPending
      FROM orders o JOIN positions p ON p.id=o.position_id AND p.bt=o.bt
      LEFT JOIN entry_fill_evidence e ON e.order_id=o.id AND e.book=o.bt
      WHERE o.bt=0 AND o.symbol=? AND p.tf IN (${range.frames.map(() => '?').join(',')})
        AND o.at>=? AND o.at<? AND o.qty>0
        ${range.scanner ? 'AND o.scanner_id=?' : ''}
      ORDER BY o.at DESC,o.id DESC LIMIT ?`,
      SYMBOL,
      ...range.frames,
      range.from,
      range.to,
      ...(range.scanner ? [range.scanner] : []),
      PAGE_ROWS + 1,
    );
    const fillMaps = new Map<number, Map<number, Fill>>();
    return {
      truncated: rows.length > PAGE_ROWS,
      rows: rows.slice(0, PAGE_ROWS).map(({ positionId, positionFills, ...row }) => {
        let fills = fillMaps.get(positionId);
        if (!fills) {
          fills = new Map();
          try {
            const decoded = JSON.parse(positionFills);
            const history: unknown = Array.isArray(decoded) ? decoded : decoded?.fills;
            if (Array.isArray(history))
              for (const f of history) if (f && Number.isSafeInteger(f.orderId)) fills.set(f.orderId, f);
          } catch {
            // Legacy or damaged metadata cannot prove liquidity or a promotion.
          }
          fillMaps.set(positionId, fills);
        }
        const fill = fills.get(row.id);
        return {
          ...row,
          positionId,
          role: fill?.liquidity ?? row.role ?? null,
          feeBeforeOffer: Number.isFinite(fill?.feeGross) ? fill!.feeGross : null,
          feeDiscount: Number.isFinite(fill?.feeDiscount) ? fill!.feeDiscount : null,
          feeWaived: typeof fill?.feeWaived === 'boolean' ? fill.feeWaived : null,
        };
      }),
    };
  });

  add('GET', '/api/paper/eth/performance', (_params, url) => {
    const range = reportWindow(app, url.searchParams);
    return tradeDiagnostics(app.db, range.from, range.to, 0, {
      symbol: SYMBOL,
      frames: range.frames,
      scanner: range.scanner,
    });
  });
}
