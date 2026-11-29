import type { AppConfig } from '../../config.ts';
import { TF_SECONDS } from '../../config.ts';
import type { LoadedScanner } from '../../scanners/registry.ts';
import type { MarketInfo } from '../../paper/engine.ts';
import type { WorkerJob, WorkerResult } from '../../pine/worker.ts';
import { observeHistoricalRun } from '../../scanners/profile.ts';
import { backtestPolicy } from '../../paper/policy.ts';
import { runBacktest } from '../../paper/backtest.ts';
import { researchProvenance } from '../../validation/provenance.ts';
import { archiveWindow, type CandleArchiveStore } from './store.ts';
export interface ArchivePeriod {
  from: number;
  to: number;
}
export async function evaluateArchive(
  store: Pick<CandleArchiveStore, 'read'>,
  scanner: LoadedScanner,
  cfg: AppConfig,
  symbol: string,
  tf: string,
  market: MarketInfo,
  periods: ArchivePeriod[],
  run: (job: Omit<WorkerJob, 'id'>) => Promise<WorkerResult>,
  now = Date.now(),
) {
  const step = (TF_SECONDS[tf] ?? 0) * 1000;
  if (/\brequest\s*(?:\.|_)\s*\w+\s*\(|\bimport\s+/.test(scanner.patched))
    throw Error(
      'archive preview requires primary-series scripts; external requests/imports need captured companion inputs',
    );
  if (step < 300000 || periods.length < 2 || periods.length > 12)
    throw Error('at least two bounded archive periods and timeframe >=5m required');
  if (
    periods.some(
      (p, i) =>
        !Number.isSafeInteger(p.from) ||
        !Number.isSafeInteger(p.to) ||
        p.from % step ||
        p.to % step ||
        p.to <= p.from ||
        p.to > now ||
        (p.to - p.from) / step > 20000 ||
        (p.to - p.from + cfg.historyBars * step) / 300000 > 200000 ||
        (i > 0 && p.from < periods[i - 1].to),
    )
  )
    throw Error('periods must be closed, aligned, ordered, non-overlapping and bounded');
  const frozen = structuredClone(cfg);
  // A present enrollment cannot be attributed to older trades. Full current fees are an explicit scenario.
  frozen.paper.scalperOffer = undefined;
  const results = [];
  for (const p of periods) {
    const from = p.from - frozen.historyBars * step;
    const subBars = store.read(symbol, '5m', from, p.to);
    const bars = archiveWindow(subBars, tf, from, p.to);
    const job = {
      scannerId: scanner.id,
      source: scanner.patched,
      symbol,
      tf,
      tickSize: market.tickSize,
      bars,
      tailBars: 'all' as const,
      plotTail: bars.length,
      inputs: frozen.scanners[scanner.id]?.inputs,
      timezone: frozen.scanners[scanner.id]?.timezone,
    };
    const res = await run(job);
    if (!res.ok) throw Error(`archive scanner failed: ${res.error}`);
    const { events, profile } = observeHistoricalRun(
      scanner,
      frozen.scanners[scanner.id],
      symbol,
      tf,
      bars,
      res,
      'archive-oos-preview',
    );
    const policy = backtestPolicy(frozen, scanner.id, tf, 'account', { productFees: market.productFees });
    const bt = runBacktest({
      scannerId: scanner.id,
      scannerName: scanner.name,
      symbol,
      tf,
      bars: bars.filter((b) => b.time >= p.from),
      events: events.filter((e) => e.barTime >= p.from && e.barTime < p.to),
      ...policy,
      ...market,
    });
    const options = {
      purpose: 'archive-oos-preview',
      evaluation: p,
      warmupBars: frozen.historyBars,
      feeScenario: 'current-full-product-fees-no-offer',
      funding: 'unavailable',
      tickDepth: 'unavailable',
      automaticPromotion: false,
    };
    results.push({
      period: p,
      reading: profile.signature,
      provenance: researchProvenance(
        frozen,
        scanner.patched,
        scanner.id,
        symbol,
        tf,
        market,
        bars,
        false,
        options,
        subBars,
      ),
      stats: bt.stats,
      costCoverage: bt.costCoverage,
      rejected: bt.rejected,
    });
  }
  return {
    kind: 'candle-only-archive-research',
    promotionEvidence: false,
    limitations: [
      'No historical tick/depth queue or funding reconstruction',
      'Historical script execution can repaint; closed-bar causal verification still required',
      'Fixed current policy across disjoint periods; no tuning on holdout',
    ],
    results,
  };
}
