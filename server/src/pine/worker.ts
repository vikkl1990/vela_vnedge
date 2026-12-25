/**
 * Worker thread: runs one Pine script through PineTS against a candle array and returns a
 * compact, serialisable digest (alerts, shape hits, labels, plot tails). Runs isolated so a
 * runaway script cannot block the event loop of the main process.
 */
import {signalMetadataText} from '../../../shared/signalMetadata.ts';
import { parentPort, workerData } from 'node:worker_threads';
import { ledgerAlerts } from './strategyLedger.ts';
import { pineLibraries } from './libraries.ts';
import { PineTS } from 'pinets';
import { ictWorkerClock, quarterProgram } from './ethSecondary.ts';
import { tryPrefix } from './ethPrefixClient.ts';
import { marketProvider, WorkerPrograms } from './ethWorker.ts';
import { type ProviderBar } from './provider.ts';
import { DeltaRest } from '../delta/rest.ts';
import { TF_SECONDS, TF_TO_PINE } from '../config.ts';
import type { FlowMinute } from '../orderflow/store.ts';

export interface WorkerJob {
  ethLiveClose?: number; // Aligned non-quarter ETH Paper close, never a background or replay job.
  ethQuarterClose?: number; // Set by the ETH Paper pool only for full live quarter-hour jobs.
  prefixChecked?: true; // The ETH dispatcher already attempted this exact job.
  id: number;
  scannerId: string;
  source: string;
  symbol: string;
  tf: string;              // Delta resolution
  tickSize: number;
  bars: ProviderBar[];     // ascending, closed bars
  /** Return alerts/shape hits for the last N bars only (live) or all (backtest). */
  tailBars: number | 'all';
  /** Number of plot points to return for charting overlays. */
  plotTail: number;
  /**
   * Decision 164: keep the pre-fix reading of `alertcondition(c, title = …, message = …)` (the title left as PineTS's object,
   * so the condition carries no direction). Set by the pool for scanners whose record was earned that way.
   */
  legacyConditionTitles?: boolean;
  /** Per-script `input.*` overrides keyed by variable name or title (see pine/inputs.ts). */
  inputs?: Record<string, number | string | boolean>;
  /** IANA timezone for the script's sessions (default Etc/UTC). */
  timezone?: string;
  footprints?: FlowMinute[];
  /** Research: also return the strategy's own closed and open trades (own-exits backtest). Off for the live scan. */
  ledger?: boolean;
}

/** One trade from a strategy's own ledger. `size` is signed (negative = short); open trades have no exit. */
export interface LedgerTrade { size: number; entryPrice: number; exitPrice: number | null; entryIdx: number; exitIdx: number | null }
export interface WorkerAlert { barIndex: number; time: number; type: 'alert' | 'alertcondition'; title?: string; message: string }
export interface WorkerShape { key?: string; title: string; shape?: string; location?: string; color?: string; times: number[] }
export interface WorkerLabel { time: number; y: number; text: string; color?: string; style?: string; barIndex?: number; /** Decision 172: the bar the label was created on, from the label stamp; absent when the script set no stamp. */ createdAt?: number }
export interface WorkerPlot { key?: string; title: string; style: string; overlay: boolean; color?: string; data: Array<{ time: number; value: number | null; color?: string }> }

export interface WorkerResult {
  id: number;
  ok: boolean;
  error?: string;
  ms: number;
  bars: number;
  lastBarTime: number;
  title?: string;
  overlay?: boolean;
  warnings: number;
  dataWarnings?: string[];
  signalMetadata?: string;
  alerts: WorkerAlert[];
  shapes: WorkerShape[];
  labels: WorkerLabel[];
  plots: WorkerPlot[];
  /** Present only when the job asked for it (`ledger`). */
  ledger?: { closed: LedgerTrade[]; open: LedgerTrade[] };
}

const programs = new WorkerPrograms();
// Idle replacement threads may compile prior successful source versions.
// Do not evaluate a bar, seed data, or acknowledge any scanner run here.
if (parentPort && Array.isArray(workerData?.ethWarmup)) {
  for (const source of workerData.ethWarmup.slice(0, 4)) {
    try {
      const script = programs.get(source);
      if (typeof script !== 'string') script.prepare();
    } catch {
      // An ordinary run must still report its own compilation failure.
    }
  }
}
const rest = new DeltaRest();
const htfCache = new Map<string, { at: number; bars: ProviderBar[] }>();

export function higherWindowKey(symbol: string, tf: string, bars: number, endMs: number, secs: number) {
  return symbol === 'ETHUSD' ? `${symbol}:${tf}:${endMs}:${bars}` : `${symbol}:${tf}:${Math.floor(endMs / (secs * 1000))}`;
}

async function fetchOther(symbol: string, deltaTf: string, bars: number, endMs: number): Promise<ProviderBar[]> {
  const secs = TF_SECONDS[deltaTf] ?? (deltaTf === '1w' ? 604800 : 2592000);
  // decision 184: keyed by the window's end as well — a cut window (the repaint check, the screen's holdout) and the full
  // window must not share higher-timeframe bars, or the result depends on which ran first on this worker
  // A warm ETH worker may see more than one primary close within a higher
  // candle. Never reuse an in-progress OHLCV series from a different close or lookback.
  const key = higherWindowKey(symbol, deltaTf, bars, endMs, secs);
  const cached = htfCache.get(key);
  if (cached && Date.now() - cached.at < secs * 1000 * 0.5 && cached.bars.length >= bars) return cached.bars;
  if (htfCache.size > 64) htfCache.delete(htfCache.keys().next().value!);
  const endSec = Math.floor(endMs / 1000);
  let list: Awaited<ReturnType<typeof rest.candles>> = [];
  try { list = await rest.candles(symbol, deltaTf, endSec - secs * (bars + 2), endSec + secs, bars + 10); } catch (e) { console.warn(`[worker] HTF fetch ${symbol} ${deltaTf} failed: ${(e as Error).message}`); list = []; }
  const out = list.map(c => ({ time: c.time * 1000, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume }));
  htfCache.set(key, { at: Date.now(), bars: out });
  return out;
}

function ledgerTrades(st: any): { closed: LedgerTrade[]; open: LedgerTrade[] } {
  const one = (t: any, closed: boolean): LedgerTrade => ({ size: Number(t.size), entryPrice: Number(t.entry_price), exitPrice: closed ? Number(t.exit_price) : null,
    entryIdx: Number(t.entry_bar_index), exitIdx: closed ? Number(t.exit_bar_index) : null });
  const ok = (t: LedgerTrade) => Number.isFinite(t.size) && t.size !== 0 && t.entryPrice > 0 && (t.exitPrice === null || t.exitPrice > 0);
  return { closed: (st.closedtrades ?? []).map((t: any) => one(t, true)).filter(ok), open: (st.opentrades ?? []).map((t: any) => one(t, false)).filter(ok) };
}

function shapeKind(opts: any): string | undefined {
  const s = opts?.shape ?? opts?.char;
  return typeof s === 'string' ? s.replace(/^shape_/, '') : undefined;
}

export async function runJob(job: WorkerJob, prepare?: (pine: PineTS) => Promise<void>): Promise<WorkerResult> {
  const t0 = Date.now();
  const base: WorkerResult = { id: job.id, ok: false, ms: 0, bars: job.bars.length, lastBarTime: job.bars.at(-1)?.time ?? 0, warnings: 0, alerts: [], shapes: [], labels: [], plots: [] };
  try {
    const program = programs.get(job);
    let extraRead = false;
    const deny = async (): Promise<never> => {
      extraRead = true;
      throw Error('Additional data requires a full run');
    };
    const provider = marketProvider(job, prepare ? deny : fetchOther);
    if (prepare) {
      const load = provider.getMarketData.bind(provider);
      let read = false;
      provider.getMarketData = async (...args) => {
        if (read) return deny();
        read = true;
        return load(...args);
      };
    }
    if (/\brequest\.footprint\s*\(/.test(job.source)) {
      const observed = await provider.getFootprintData(job.symbol, TF_TO_PINE[job.tf] ?? '15');
      const latest = job.bars.at(-1)?.time;
      if (!observed.some(b => b.openTime === latest)) base.dataWarnings = ['Footprint unavailable for the latest closed bar: collection warm-up, unsupported market or a tape gap'];
    }
    const pine = new PineTS(provider as any, job.symbol, TF_TO_PINE[job.tf] ?? '15', prepare ? 1000 : job.bars.length);
    pine.setImportResolver(pineLibraries().resolver(job.source));
    pine.setAlertMode('all');
    pine.setMaxLoops(200_000);
    if (prepare) await prepare(pine);
    const ctx: any = await pine.run(prepare ? program : quarterProgram(job, program));
    if (extraRead) throw Error('Additional data requires a full run');
    base.bars = job.bars.length;
    base.lastBarTime = job.bars.at(-1)?.time ?? 0;
    const n = job.bars.length;
    const fromIdx = job.tailBars === 'all' ? 0 : Math.max(0, n - job.tailBars);
    const timeAt = (i: number) => job.bars[i]?.time ?? 0;

    const alerts: WorkerAlert[] = [];
    for (const a of ctx.alerts ?? []) {
      if (a.bar_index < fromIdx) continue;
      // PineTS hands `alertcondition(c, title = …, message = …)` back as one object in `title` with an empty message;
      // unpacked here (decision 164), except for a scanner whose record was earned on the old, unreadable title
      const named = !job.legacyConditionTitles && a.title && typeof a.title === 'object' ? a.title as { title?: unknown; message?: unknown } : null;
      const title = named ? (named.title != null ? String(named.title) : undefined) : a.title;
      const message = String((named && !a.message ? named.message : a.message) ?? '');
      alerts.push({ barIndex: a.bar_index, time: a.time ?? timeAt(a.bar_index), type: a.type, title, message });
    }
    // strategy() scripts trade through strategy.entry / strategy.exit, not alerts. The runtime keeps
    // their ledger; each fill becomes a machine-readable message at the bar it FILLED on (by default
    // the bar after the signal), so a strategy can never be acted on before its order could exist.
    // A fill on the last bar also carries the stop and limit the strategy has resting for it (decision 111).
    if (ctx.strategy) alerts.push(...ledgerAlerts(ctx.strategy, fromIdx, n - 1, timeAt));

    const shapes: WorkerShape[] = [];
    const plots: WorkerPlot[] = [];
    for (const [key, pl] of Object.entries<any>(ctx.plots ?? {})) {
      if (key.startsWith('__')) continue;
      const opts = pl.options ?? {};
      const data: any[] = pl.data ?? [];
      if (opts.style === 'shape' || opts.style === 'char') {
        const times: number[] = [];
        for (let i = Math.max(0, data.length - (job.tailBars === 'all' ? data.length : job.tailBars)); i < data.length; i++) {
          const d = data[i];
          if (d && d.value !== false && d.value !== null && d.value !== undefined && d.value !== 0 && !Number.isNaN(d.value)) times.push(d.time);
        }
        shapes.push({ key, title: pl.title ?? key, shape: shapeKind(opts), location: opts.location, color: opts.color, times });
        continue;
      }
      if (opts.style === 'fill' || opts.style === 'bgcolor' || opts.style === 'barcolor') continue;
      const tail = data.slice(-job.plotTail).map((d: any) => ({ time: d.time, value: (typeof d.value === 'number' && Number.isFinite(d.value)) ? d.value : null, color: d.options?.color ?? d.color }));
      if (tail.some(p => p.value !== null)) plots.push({ key, title: pl.title ?? key, style: opts.style ?? 'line', overlay: Boolean(ctx.indicator?.overlay ?? opts.overlay), color: opts.color, data: tail });
    }

    const labels: WorkerLabel[] = [];
    const rawLabels: any[] = ctx.plots?.__labels__?.data?.at(-1)?.value ?? [];
    for (const l of rawLabels.slice(-300)) {
      const y = Number(l.y ?? l.price);
      const t = Number(l.x ?? l.time ?? l.bar_time ?? 0);
      const time = (l.xloc === 'bar_index' || (t > 0 && t < 1e9)) ? timeAt(Math.round(t)) : t;
      if (!Number.isFinite(y)) continue;
      const stamp = /^vn:(\d+)$/.exec(String(l.tooltip ?? ''));
      const createdAt = stamp ? timeAt(Number(stamp[1])) : undefined;
      labels.push({ time, y, text: String(l.text ?? '').slice(0, 80), color: l.color, style: l.style, createdAt });
    }

    const ledger = job.ledger && ctx.strategy ? ledgerTrades(ctx.strategy) : undefined;
    return { ...base, signalMetadata:signalMetadataText(await provider.getSymbolInfo(job.symbol)), ok: true, ms: Date.now() - t0, title: ctx.indicator?.title, overlay: ctx.indicator?.overlay, warnings: (ctx.warnings ?? []).length, alerts, shapes, labels, plots, ...(ledger ? { ledger } : {}) };
  } catch (e: any) {
    return { ...base, ok: false, ms: Date.now() - t0, error: String(e?.message ?? e).slice(0, 500) };
  }
}

if (parentPort) {
  parentPort.on('message', async (job: WorkerJob) => {
    const prepared = job.prefixChecked ? null : await tryPrefix(job);
    if (prepared) parentPort!.postMessage({ ...prepared, prefixHit: true });
    else parentPort!.postMessage(await ictWorkerClock(job, () => runJob(job)));
  });
  parentPort.postMessage({ id: -1, ok: true, ready: true, worker: workerData?.index });
} else if (process.send) {
  // forked as a process (decision 98): the same contract over IPC; the parent kills it outright when it must
  process.on('message', async (job: WorkerJob) => {
    const res = await runJob(job);
    process.send!(res);
  });
  process.send({ id: -1, ok: true, ready: true, worker: Number(process.env.WORKER_INDEX ?? -1) });
}
