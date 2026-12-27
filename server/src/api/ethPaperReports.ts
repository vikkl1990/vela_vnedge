import { ETH_STRAT } from '../scanners/ethStrat.ts';
import { signalContexts } from '../scanners/signalContext.ts';
import { ethFamilyReport, ethScoreReport } from './ethFamilies.ts';
import { ethFunnelReport } from './ethFunnel.ts';
import { journalDir, readSetupLedger } from './ethSetups.ts';
import { assignedReaders, ethFrameTiming } from './ethFrameTiming.ts';
import { ethLifecycle } from './ethLifecycle.ts';
import { ethReadings } from './ethReadings.ts';
import { ethSelectorReport, selectorNotes } from '../paper/ethSelector.ts';
import type { App } from '../app.ts';
import { tradeDiagnostics } from '../analytics/tradeDiagnostics.ts';
import { DATA_DIR, ETH_SCANNER_PAPER_FRAMES, TF_SECONDS } from '../config.ts';
import type { RunFunnel } from '../scanners/engine.ts';
import { rowToSignal } from '../db.ts';
import { quietReason } from './ethHeartbeat.ts';
import { validZeiReading } from '../scanners/ethZeiierman.ts';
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

/** The server clock selects the current close. No user time cursor, replay job or inferred execution. */
function liveBoard(app: App, tf: string) {
  const at = Date.now();
  const interval = TF_SECONDS[tf] * 1000;
  const closeAt = Math.floor(at / interval) * interval;
  const barTime = closeAt - interval;
  const cfg = app.config.get();
  const ids = assignedReaders(cfg, tf);
  const runs = app.db.all<{ scannerId: string; at: number; error: string | null; funnel: string | null }>(
    'SELECT scanner_id scannerId,at,error,funnel FROM scanner_runs WHERE symbol=? AND tf=? AND bar_time=? AND at BETWEEN ? AND ?',
    SYMBOL,
    tf,
    barTime,
    closeAt,
    at,
  );
  const signals = app.db
    .all(
      `SELECT * FROM signals WHERE symbol=? AND tf=? AND bar_time=? AND at BETWEEN ? AND ?
      AND kind IN ('entry','exit','info') ORDER BY at DESC,id DESC`,
      SYMBOL,
      tf,
      barTime,
      closeAt,
      at,
    )
    .map(rowToSignal);
  const decisions = signals.filter((s) => s.kind !== 'info');
  // A stop or resting fill can arrive without a new signal. Never attach it to an unrelated decision.
  const fills = app.db.all<{
    scannerId: string;
    id: number;
    at: number;
    positionId: number;
    price: number;
    qty: number;
    reason: string;
    fee: number | null;
  }>(
    `SELECT o.scanner_id scannerId,o.id,o.at,o.position_id positionId,o.price,o.qty,o.reason,
       CASE WHEN NOT EXISTS(SELECT 1 FROM execution_accounting a WHERE a.source_order_id=o.id AND a.state!='complete') THEN o.fee END fee
     FROM orders o INDEXED BY idx_orders_at CROSS JOIN positions p ON p.id=o.position_id AND p.bt=o.bt AND p.symbol=o.symbol AND p.scanner_id=o.scanner_id
     WHERE o.bt=0 AND o.symbol=? AND p.tf=? AND o.at BETWEEN ? AND ? AND o.qty>0 AND o.price>0
     ORDER BY o.at DESC,o.id DESC`,
    SYMBOL,
    tf,
    at - DAY,
    at,
  );
  return {
    at,
    tf,
    closeAt,
    rows: ids.map((scannerId) => {
      const run = runs.find((r) => r.scannerId === scannerId);
      let stamp: RunFunnel['ethClose'];
      let quiet: string | null = null;
      try {
        const funnel: RunFunnel | undefined = run?.funnel ? JSON.parse(run.funnel) : undefined;
        const saved = funnel?.ethClose;
        // scanner_runs is updated before its funnel. A previous stamp must never certify a new run.
        if (
          saved &&
          !run?.error &&
          saved.at === run?.at &&
          saved.completedAt >= saved.at &&
          saved.completedAt <= at
        ) {
          stamp = saved;
          quiet = quietReason(funnel);
        }
      } catch {
        /* Missing provenance remains unconfirmed. */
      }
      return {
        scannerId,
        source: run?.error ? 'failed' : (stamp?.source ?? null),
        completedAt: stamp?.completedAt ?? null,
        quiet: decisions.some((d) => d.scannerId === scannerId && d.at >= (stamp?.at ?? at)) ? null : quiet,
        decisions:
          stamp?.source === 'live'
            ? decisions.filter((d) => d.scannerId === scannerId && d.at >= stamp!.at)
            : [],
        // Context carries the script's disposition, including a trigger
        // suppressed on a candle with an independent exit or trap entry.
        contexts:
          stamp?.source === 'live'
            ? signals.filter((s) => s.kind === 'info' && s.scannerId === scannerId && s.at >= stamp!.at)
            : [],
        lastFill: fills.find((f) => f.scannerId === scannerId) ?? null,
      };
    }),
  };
}

export function ethPaperReportRoutes(add: RouteAdder, app: App) {
  add('GET', '/api/paper/eth/setup-watch', () => {
    const cfg = app.config.get();
    required(
      app.ethScalpingOnly && cfg.execution.mode === 'paper' && cfg.execution.allowProduction === false,
      'ETH Paper is required',
      409,
    );
    const s = app.ethSetupSnapshot?.();
    const at = Date.now();
    required(s && s.at <= at && at - s.at <= 5000, 'Awaiting current ETH setup monitor', 503);
    const watchIds =
      s.willy?.recent.flatMap((r) =>
        r.status === 'entry' && r.decisionId && r.assigned && willyContract(r.scannerId)
          ? [r.decisionId]
          : [],
      ) ?? [];
    const pendingIds =
      s.willy?.recent
        .filter((r) => r.reason?.startsWith('pending') && r.decisionId && watchIds.includes(r.decisionId))
        .map((r) => r.decisionId!) ?? [];
    const updates = pendingIds.length
      ? app.db.all<{
          id: number;
          scannerId: string;
          tf: string;
          side: string;
          barTime: number;
          at: number;
          action: string;
        }>(
          `SELECT id,scanner_id scannerId,tf,side,bar_time barTime,at,action FROM signals WHERE symbol='ETHUSD' AND kind='entry' AND id IN (${pendingIds.map(() => '?').join(',')})`,
          ...pendingIds,
        )
      : [];
    const ids = s.results
      .flatMap((r) => (r.decisionId && r.outcome === 'confirmed' ? [r.decisionId] : []))
      .concat(watchIds);
    // A trigger is provisional until the scanner reports it. Only a two-way
    // position link and matching Paper entry order can establish a fill.
    const fills = ids.length
      ? app.db.all<{
          scannerId: string;
          barTime: number;
          signalAt: number;
          signalId: number;
          tf: string;
          side: string;
          orderId: number;
          positionId: number;
          at: number;
          price: number;
          qty: number;
        }>(
          `SELECT s.id signalId,s.scanner_id scannerId,s.bar_time barTime,s.at signalAt,s.tf,s.side,o.id orderId,p.id positionId,o.at,o.price,o.qty
        FROM signals s JOIN positions p ON p.id=s.position_id AND p.signal_id=s.id AND p.bt=0
        AND p.scanner_id=s.scanner_id AND p.tf=s.tf AND p.symbol=s.symbol AND p.side=s.side
        JOIN orders o ON o.position_id=p.id AND o.bt=p.bt AND o.symbol=p.symbol AND o.scanner_id=p.scanner_id
        JOIN entry_fill_evidence e ON e.position_id=p.id AND e.book=0 AND e.order_id=o.id
        AND e.qty=o.qty AND e.price=o.price AND o.side=CASE p.side WHEN 'long' THEN 'buy' ELSE 'sell' END
        WHERE s.id IN (${ids.map(() => '?').join(',')}) AND s.symbol='ETHUSD' AND s.kind='entry'
        AND o.reason='entry' AND o.qty>0 AND o.price>0 AND o.at BETWEEN s.at AND ? ORDER BY o.id`,
          ...ids,
          at,
        )
      : [];
    return {
      ...s,
      willy: s.willy && {
        ...s.willy,
        recent: s.willy.recent.map((r) => {
          if (!r.decisionId || r.status !== 'entry' || !r.assigned || !willyContract(r.scannerId)) return r;
          const fill = fills.find(
            (f) =>
              f.scannerId === r.scannerId &&
              f.signalId === r.decisionId &&
              f.tf === r.tf &&
              f.side === (r.long ? 'long' : 'short') &&
              f.barTime === r.closeAt - TF_SECONDS[r.tf] * 1000 &&
              f.signalAt >= r.closeAt &&
              f.signalAt <= r.endedAt,
          );
          if (fill) return { ...r, fill };
          const update = updates.find(
            (u) =>
              u.id === r.decisionId &&
              u.scannerId === r.scannerId &&
              u.tf === r.tf &&
              u.side === (r.long ? 'long' : 'short') &&
              u.barTime === r.closeAt - TF_SECONDS[r.tf] * 1000 &&
              u.at >= r.closeAt &&
              u.at <= r.endedAt,
          );
          return update ? { ...r, reason: update.action.slice(0, 150) } : r;
        }),
      },
      results: s.results.map((r) => {
        const fill = fills.find(
          (f) =>
            f.scannerId === ETH_STRAT &&
            f.signalId === r.decisionId &&
            f.tf === r.tf &&
            f.side === (r.long ? 'long' : 'short'),
        );
        return fill ? { ...r, fill } : r;
      }),
    };
  });
  add('GET', '/api/paper/eth/frame-timing', () => {
    required(app.ethScalpingOnly, 'ETH scalping profile is required', 409);
    return ethFrameTiming(app.db, app.config.get());
  });
  add('GET', '/api/paper/eth/lifecycle', (_params, url) => {
    required(app.ethScalpingOnly, 'ETH scalping profile is required', 409);
    const tf = url.searchParams.get('tf');
    required(tf && ETH_SCANNER_PAPER_FRAMES.includes(tf), 'Choose an ETH scalping timeframe');
    const scanner = url.searchParams.get('scanner') || undefined;
    const read = () => ethLifecycle(app.db, tf, scanner);
    return app.db.readOnly ? app.db.transaction(read) : read();
  });
  add('GET', '/api/paper/eth/live', (_params, url) => {
    required(app.ethScalpingOnly, 'ETH scalping profile is required', 409);
    const tf = url.searchParams.get('tf');
    required(tf && ETH_SCANNER_PAPER_FRAMES.includes(tf), 'Choose an ETH scalping timeframe');
    return app.db.readOnly ? app.db.transaction(() => liveBoard(app, tf)) : liveBoard(app, tf);
  });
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

  add('GET', '/api/paper/eth/readings', () => {
    required(app.ethScalpingOnly, 'ETH scalping profile is required', 409);
    const at = Date.now();
    const bars = (tf: string, limit: number) => app.candles.get(SYMBOL, tf, { limit, closedOnly: true });
    return ethReadings({
      at,
      one: bars('1m', 195),
      five: bars('5m', 15),
      quarter: bars('15m', 96),
      funding: app.marks.funding(SYMBOL) ?? null,
      book: app.depthRecorder.displayedLevels(SYMBOL, at),
    });
  });

  // Decision 387: live setups recorded by the lab's watcher. A file read; record-only.
  add('GET', '/api/paper/eth/setups', () => {
    required(app.ethScalpingOnly, 'ETH scalping profile is required', 409);
    return readSetupLedger(journalDir(app.db.file, DATA_DIR));
  });

  // Decision 386: the desk's signal funnel over the last hours.
  add('GET', '/api/paper/eth/funnel', (_params, url) => {
    required(app.ethScalpingOnly, 'ETH scalping profile is required', 409);
    const hours = Number(url.searchParams.get('hours') ?? 24);
    required(Number.isInteger(hours) && hours >= 1 && hours <= 168, 'Choose 1 to 168 hours');
    const now = Date.now();
    return ethFunnelReport(app.db, ETH_SCANNER_PAPER_FRAMES, now - hours * 3_600_000, now, now);
  });

  add('GET', '/api/paper/eth/families', (_params, url) => {
    required(app.ethScalpingOnly, 'ETH scalping profile is required', 409);
    const hours = Number(url.searchParams.get('hours') ?? 24);
    required(Number.isInteger(hours) && hours >= 1 && hours <= 168, 'Choose 1 to 168 hours');
    const now = Date.now();
    const read = () =>
      ethFamilyReport(
        app.db,
        app.config.get(),
        (id) => app.registry.get(id),
        ETH_SCANNER_PAPER_FRAMES,
        now - hours * 3_600_000,
        now,
      );
    return app.db.readOnly ? app.db.transaction(read) : read();
  });

  add('GET', '/api/paper/eth/scorecard', () => {
    required(app.ethScalpingOnly, 'ETH scalping profile is required', 409);
    const now = Date.now();
    const bars = app.candles.get(SYMBOL, '1m', { limit: 1000, closedOnly: true });
    return ethScoreReport(app.db, bars, now);
  });

  add('GET', '/api/paper/eth/selector', (_params, url) => {
    required(app.ethScalpingOnly, 'ETH scalping profile is required', 409);
    const days = Number(url.searchParams.get('days') ?? 7);
    required(Number.isInteger(days) && days >= 1 && days <= 90, 'Choose 1 to 90 days');
    const now = Date.now();
    const read = () => ethSelectorReport(app.db, now - days * 86_400_000, now, now);
    return app.db.readOnly ? app.db.transaction(read) : read();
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
      if ((!contract && !validZeiReading(scannerId, allocation)) || !allocation.enabled || allocation.hidden)
        return [];
      const loaded = app.registry.get(scannerId);
      const scheduled = !!loaded && app.scanners.isActive(loaded);
      const held = !scheduled ? (app.scanners.health.row(scannerId)?.reason ?? loaded?.reason ?? null) : null;
      return (allocation.pairs ?? [])
        .filter((p) => p.symbol === SYMBOL && ETH_SCANNER_PAPER_FRAMES.includes(p.tf))
        .map((p) => ({
          scannerId,
          name: contract?.name ?? loaded?.name ?? scannerId,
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
    const outcome = url.searchParams.get('outcome');
    const rejectedOnly = outcome === 'rejected';
    const rows = app.db.signals({
      symbol: SYMBOL,
      tf: range.tf,
      scanner: range.scanner,
      since: range.from,
      until: range.to,
      rejectedOnly,
      ...(rejectedOnly ? { kind: 'entry' } : {}),
      // Context rows share the page cap; this view keeps only what was decided.
      ...(outcome === 'trades' ? { kinds: ['entry', 'exit'] } : {}),
      limit: PAGE_ROWS + 1,
    });
    const page = rows.slice(0, PAGE_ROWS);
    // The selector's figures for each entry row: reward after costs, and what a refused signal went on to do.
    const notes = selectorNotes(
      app.db,
      page.filter((r) => r.kind === 'entry').map((r) => r.id),
    );
    // Decision 381: stop distance, fee share and the last hour, as recorded when the signal arrived.
    const contexts = signalContexts(
      app.db,
      page.filter((r) => r.kind === 'entry').map((r) => r.id),
    );
    return {
      rows: page.map((r) => ({
        ...r,
        ...(notes.has(r.id) ? { selector: notes.get(r.id) } : {}),
        ...(contexts.has(r.id) ? { context: contexts.get(r.id) } : {}),
      })),
      truncated: rows.length > PAGE_ROWS,
    };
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
