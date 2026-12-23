import type { App } from '../app.ts';
import { TF_SECONDS } from '../config.ts';
import { readingLegacy } from '../scanners/legacy.ts';
import { LOOKBACK_BARS } from '../scanners/watermark.ts';
import { prefixGeneration, seedable, seedPrefix } from '../pine/ethPrefixClient.ts';
import type { WorkerJob } from '../pine/worker.ts';

type Source = Pick<App, 'config' | 'registry' | 'candles' | 'scanners'>;
const symbol = 'ETHUSD';

/** Use only assigned, active readers and a ready closed series. No REST
 * reads, replay requests, signal delivery or watermark advances here. */
export function coldJobs(app: Source, tf: '3m' | '5m' | '15m' | '30m', now: number): WorkerJob[] | null {
  const cfg = app.config.get();
  if (
    cfg.runtimeProfile !== 'eth-scalping' ||
    cfg.execution.mode !== 'paper' ||
    cfg.execution.allowProduction !== false ||
    cfg.symbols.length !== 1 ||
    cfg.symbols[0] !== symbol ||
    cfg.historyBars !== 1000
  )
    return null;
  const meta = app.candles.tracked().find((x) => x.symbol === symbol && x.tf === tf);
  const span = TF_SECONDS[tf] * 1000;
  if (
    !meta?.loaded ||
    meta.dormant ||
    meta.recovering ||
    meta.lastClosedBarTime !== Math.floor(now / span) * span - span
  )
    return null;
  const market = app.scanners.cachedMarketInfo(symbol);
  if (!market || !Number.isFinite(market.tickSize) || market.tickSize <= 0) return null;
  const bars = app.candles.get(symbol, tf, { closedOnly: true, limit: cfg.historyBars });
  if (
    (bars.length !== cfg.historyBars && bars.length !== cfg.historyBars - 1) ||
    bars.at(-1)?.time !== meta.lastClosedBarTime
  )
    return null;
  const jobs: WorkerJob[] = [];
  for (const s of app.registry.all()) {
    if (!app.scanners.isActive(s) || !app.scanners.runsOn(s.id, symbol, tf)) continue;
    const sc = app.scanners.scannerConfig(s.id);
    const job: WorkerJob = {
      id: 0,
      scannerId: s.id,
      source: s.patched,
      symbol,
      tf,
      tickSize: market.tickSize,
      bars,
      tailBars: LOOKBACK_BARS + 1,
      plotTail: sc.rule ? bars.length : 400,
      inputs: sc.inputs && Object.keys(sc.inputs).length ? sc.inputs : undefined,
      timezone: sc.timezone,
      legacyConditionTitles: readingLegacy().has(s.id),
    };
    if (seedable(job, now)) jobs.push(job);
  }
  return jobs;
}

export function startPrefixWarmup(app: Source) {
  let generation: string | null = null,
    busy = false,
    stopped = false;
  const done = new Set<string>();
  const seeded = new Set<string>();
  async function poll() {
    const phase = Date.now() % 60000;
    if (stopped || busy || phase < 17000 || phase > 44000) return;
    const current = prefixGeneration();
    if (!current) return;
    if (current !== generation) {
      generation = current;
      done.clear();
      seeded.clear();
    }
    if (done.size === 4) return;
    busy = true;
    try {
      for (const tf of ['5m', '3m', '15m', '30m'] as const) {
        if (done.has(tf)) continue;
        const jobs = coldJobs(app, tf, Date.now());
        if (!jobs?.length) continue;
        // One socket at a time. A failed or slow helper can wait for the
        // next idle interval. Natural close jobs always have precedence.
        for (const job of jobs) {
          const key = job.scannerId + '/' + tf + '/' + job.bars.at(-1)!.time;
          if (seeded.has(key)) continue;
          if (stopped || Date.now() % 60000 > 47000 || !(await seedPrefix(job))) return;
          seeded.add(key);
        }
        done.add(tf);
      }
    } finally {
      busy = false;
    }
  }
  const timer = setInterval(() => void poll().catch(() => undefined), 5000);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
