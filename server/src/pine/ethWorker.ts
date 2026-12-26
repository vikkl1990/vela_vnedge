import { createHash } from 'node:crypto';
import { velaChartSource } from '../../../shared/velaAuthor.ts';
import { Indicator } from 'pinets';
import { synapseFrames } from '../../../shared/ethSynapse.ts';
import { DeltaPineProvider, parseTicker, toKlines, type DeltaPineProviderOptions } from './provider.ts';
import type { WorkerJob } from './worker.ts';

// This revision requests exactly these unconditional ETH higher frames. Do
// not speculate on conditional, edited or user-supplied security calls.
const STRAT = new Set([
  '13d6c8e84a6b5658486f88844021b67490df2f7aa6442babef0848ffdbccda20',
  // ETH Paper v2 keeps the same unconditional higher-frame requests.
  'e77c19b4af56ea4c12b6958ecaf690fbff97f7ca31c5459528536b72d2e25604',
]);
const frames = ['15', '30', '60', '240', 'D', 'W', 'M', '3M'];
type FetchOther = NonNullable<DeltaPineProviderOptions['fetchOther']>;

/** One fan-out per run. Use the very same provider for range calculation,
 * aggregation and clipping. Keep in-flight work local to this exact window. */
export function marketProvider(job: WorkerJob, load: FetchOther): DeltaPineProvider {
  const opts = {
    symbol: job.symbol,
    tf: job.tf,
    tickSize: job.tickSize,
    timezone: job.timezone,
    bars: job.bars,
    footprints: job.footprints,
  };
  // Numeric Pine resolutions 4, 12 and 20 have no Delta resolution code.
  // Catch them before the generic provider's unknown-resolution fallback.
  if (
    job.symbol === 'ETHUSD' &&
    ['synapse-trail-pro-author-native', 'synapse-trail-pro'].includes(job.scannerId) &&
    ['1m', '3m', '5m'].includes(job.tf)
  ) {
    const provider = new DeltaPineProvider({ ...opts, fetchOther: load });
    const original = provider.getMarketData.bind(provider);
    const minutes = parseInt(job.tf, 10);
    provider.getMarketData = async (ticker, tf, limit) => {
      const { symbol, modifier } = parseTicker(ticker, job.symbol);
      if (String(tf) !== String(minutes * 4) || symbol !== job.symbol || modifier)
        return original(ticker, tf, limit);
      const bars = synapseFrames(job.bars, minutes * 60000);
      const series = toKlines(bars, minutes * 240);
      if (job.tailBars !== 'all' && !job.ledger && process.env.NODE_ENV === 'production') {
        console.info(
          '[synapse] ETHUSD',
          job.tf,
          '->',
          minutes * 4 + 'm',
          'bars',
          bars.length,
          'through',
          job.bars.at(-1)?.time,
        );
      }
      return limit ? series.slice(-limit) : series;
    };
    return provider;
  }
  if (
    job.symbol !== 'ETHUSD' ||
    job.scannerId !== 'strat-trap-vwap-engine-author-native' ||
    !job.bars.length ||
    !STRAT.has(createHash('sha256').update(job.source).digest('hex'))
  ) {
    return new DeltaPineProvider({ ...opts, fetchOther: load });
  }
  const pending = new Map<string, ReturnType<FetchOther>>();
  let active = 0;
  const waiting: Array<() => void> = [];
  const fetchOther: FetchOther = (symbol, tf, n, end) => {
    const key = JSON.stringify([symbol, tf, n, end]);
    const existing = pending.get(key);
    if (existing) return existing;
    const promise = (async () => {
      if (active >= 2) await new Promise<void>((resolve) => waiting.push(resolve));
      else active++;
      try {
        return await load(symbol, tf, n, end);
      } finally {
        const resume = waiting.shift();
        if (resume) resume();
        else active--;
      }
    })();
    pending.set(key, promise);
    return promise;
  };
  // Separate provider caches ensure request.security still applies its
  // original first-call limit. Two lanes bound simultaneous Delta requests.
  const warm = new DeltaPineProvider({ ...opts, fetchOther });
  let next = 0;
  async function prime() {
    while (next < frames.length) await warm.getMarketData(job.symbol, frames[next++]);
  }
  void Promise.all([prime(), prime()]).catch(() => {
    /* The actual call owns error handling. */
  });
  return new DeltaPineProvider({ ...opts, fetchOther });
}

/** Cache compiled code only. PineTS allocates a new execution context,
 * indicator series, account and data provider for every run. */
export class WorkerPrograms {
  private cache = new Map<string, Indicator>();
  get(job: Pick<WorkerJob, 'source' | 'inputs' | 'symbol' | 'scannerId'> & { tf?: string }) {
    const { inputs } = job;
    const source = velaChartSource(job.scannerId,job.source,job.tf);
    const hasInputs = inputs && Object.keys(inputs).length;
    const reuse =
      job.symbol === 'ETHUSD' &&
      source.length < 180000 &&
      !/^\s*import\s/m.test(source) &&
      Object.values(inputs ?? {}).every(
        (v) =>
          typeof v === 'string' ||
          typeof v === 'boolean' ||
          (typeof v === 'number' && Number.isFinite(v) && !Object.is(v, -0)),
      );
    if (!hasInputs && !reuse) return source;
    const key = reuse ? JSON.stringify([job.scannerId, source, inputs ?? {}]) : '';
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    const ind = new Indicator(source);
    const bad: string[] = [];
    for (const [k, v] of Object.entries(inputs ?? {})) {
      try {
        (ind.input as Record<string, unknown>)[k] = v;
      } catch (e) {
        bad.push(String(e instanceof Error ? e.message : e));
      }
    }
    if (bad.length) throw Error('input overrides rejected: ' + bad.join('; '));
    if (key) {
      if (this.cache.size >= 6) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(key, ind);
    }
    return ind;
  }
}
