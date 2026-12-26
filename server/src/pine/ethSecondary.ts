import { velaChartSource } from '../../../shared/velaAuthor.ts';
const ictCompiled: Record<string, string> = {
  '1m': 'ca11a094f7ff40b24f052812ae4181b7da7e85cf7e3e708d35e9eb1f46356d43',
  '3m': '32c99832a82f387dca30e6d19dbc3334d89f451335a94709f300bd1e951dcdf2',
  '5m': 'd24f2bfd4460f7446ab622983fd6c0a0bae4715bbc0b9930d86d3306cb256c6c',
  '15m': '64ce45cb76083a58aa156fffcd8055f3960eaa985f3b46c9f688cab00e70af53',
  '30m': 'ef03935eb7aa066f60db73f61457e8dee6e1bc2bd74bd0f90f472525364dc800',
};
import { createHash } from 'node:crypto';
import { Indicator, type PreparedScript } from 'pinets';
import { TF_SECONDS } from '../config.ts';
import type { WorkerJob } from './worker.ts';

// PineTS 0.13.1 runs the statements leading to each security call again
// on the secondary series. These expressions depend only on OHLC and literal
// parameters. Pin both the source and every compiled secondary body. Changes
// to either, including a compiler update, use the ordinary indicator.
type Expression =
  | 'original'
  | 'previousDays'
  | 'ohlc'
  | 'previousRange'
  | 'cloudState'
  | 'current20'
  | 'current50'
  | 'previousClose'
  | 'sma50'
  | 'ema21'
  | 'ema50'
  | 'emaPair'
  | 'closeEma'
  | 'emaClose'
  | 'trend'
  | 'pivotHigh'
  | 'pivotLow';
type Plan = { defaultsOnly?: boolean; source: string; compiled: string; params: Record<string, Expression> };
const plans = new Map<string, Plan>([
  // Keep ICT's stateful 4h structure function verbatim. Daily/weekly
  // requests only consume previous highs, lows and the daily close.
  [
    'ict-structure-engine',
    {
      source: '51a714eaf705ead35053a0e3d2a0a0c126fcf5b6903cc1c20fd1d90498294cbe',
      compiled: 'ca11a094f7ff40b24f052812ae4181b7da7e85cf7e3e708d35e9eb1f46356d43',
      params: { p815: 'original', p819: 'previousDays', p823: 'previousRange' },
    },
  ],
  [
    'adaptive-ichimoku-nexus',
    {
      defaultsOnly: true,
      // The ETH Paper cloud plan (eth-ichimoku-cloud-plan-v1) changes the alerts only; the secondary bodies are the author's.
      source: '1b47a09d9499ec1f563fd13d04985c437c2832740206e10d1374e2767bc1b68b',
      compiled: '17f663f29b08d56fa4d97302edd1e49749d40ddd7cc6e5a2057d21792aa6a1ea',
      params: { p617: 'cloudState', p625: 'cloudState', p633: 'cloudState' },
    },
  ],
  // For input-driven lengths the default is part of the pinned source.
  // An override, even by display title, must go through the ordinary program.
  [
    'meridian-flow',
    {
      defaultsOnly: true,
      source: 'ed9dd23b34083d311bc86abe85f4fc6da46b74fe88b75ad1f6248af1c619bbca',
      compiled: 'a683c8913d05a2f5b003af9e7f6762cfc07d5e9e284179095aa8a29935193c5f',
      params: { p368: 'ema50' },
    },
  ],
  [
    'mirage-liquidity-sweep-pro',
    {
      defaultsOnly: true,
      source: 'b2c91098b85d1e7fac93b9ddb2b830212362161a79098a26d5dcd6ea5d99ecd6',
      compiled: '9f5271ff9ab0d364171766cdc4e9057544f3a147dbf18c41ffc5641ad0c58db0',
      params: { p353: 'closeEma' },
    },
  ],
  [
    'smart-breakout-targets',
    {
      defaultsOnly: true,
      source: '69e7f4b20db80ba49aa69e1fde291b610912d5008fb08c9be849e015af240768',
      compiled: 'bc36f4a9377385dd9b0f13008040f5388fd084df93037f460c21694d703b1a7f',
      params: { p249: 'sma50', p256: 'previousClose' },
    },
  ],
  [
    'stealthtrail-supertrend-ml-pro',
    {
      source: 'b8365f4dcab8cbe2435a941c4dc27e1da1a460c9e8118ee5f1fc29ce42674aa6',
      compiled: '94fa5a43d2f171cfd58861a76a97bd63581792edda974f767398d288c28a65f4',
      params: { p595: 'current20', p601: 'current50' },
    },
  ],
  [
    'strat-trap-vwap-engine-author-native',
    {
      source: '559480929a3aa7ac68e945fade75745b9b0b2cfa805157cc3216c752e9ad303d',
      compiled: '0e694982b358200356e85b5aac324de1c98a331bdb9f8dce8396a6afbfe953c9',
      params: {
        p466: 'ohlc',
        p469: 'ohlc',
        p472: 'ohlc',
        p475: 'ohlc',
        p478: 'ohlc',
        p481: 'ohlc',
        p484: 'ohlc',
        p487: 'ohlc',
        p627: 'previousRange',
        p631: 'previousRange',
        p635: 'previousRange',
      },
    },
  ],
  [
    'synapse-trail-pro-author-native',
    {
      source: '3178d9aaf04c0b302a7f2e9a78d8afc71d74dbb364706ca3fe43aa334f364c0f',
      compiled: '00f24fe6f0a486d2073914ee9e52911f4506f33fcef2def0ce5bc462f4cc3430',
      params: { p502: 'closeEma', p545: 'previousRange' },
    },
  ],
  [
    'reactive-trail-system-author-native',
    {
      source: '062263d3ed08f7e9c4c7a693385da03981616b3aae87e1da98e7b74827112aff',
      compiled: 'a5a5e7de985485e88af30780b8021fdbc0211c78519924136c821102377eb6d6',
      params: { p408: 'emaClose' },
    },
  ],
  [
    'adaptive-squeeze-momentum-pro',
    {
      source: '74f10ae21a44df16f2960c4f9d0de6ffcdf4b47c2a4438d66e30cc8113219895',
      compiled: 'c960302b2ace0d9cefa3f2b838ad5a65a79d5808bd304ea94e012e462f4c2de2',
      params: { p230: 'ema21', p238: 'ema50' },
    },
  ],
  [
    'phantom-trend-cloud',
    {
      source: '1afd3c2e6d2e40dc3d1d492af1b1dbd7afff815a746e9dff004a8695aa3c0231',
      compiled: '776d2763243baa004ce549dfdbe59f767c49607a9b62e167065b5a8863786d80',
      params: { p213: 'emaPair' },
    },
  ],
  [
    'smarttrend-pro',
    {
      source: '1dec2f17dbd7df807a70a10e332ccdfe6bd831ba27c8316c7552062072aca547',
      compiled: 'd957da216845d19215519e8f24cf088528dc4799ee47645254715ac664f3c9df',
      params: { p385: 'trend', p393: 'trend', p401: 'trend', p409: 'trend', p417: 'trend' },
    },
  ],
  [
    'liquidity-pools-pro',
    {
      source: '0645a7103ae720e5b2321aebf6d0b6d253f67669a91bdea786a6fa6597032bcd',
      compiled: '26e87a8e1d7e9db570a4d8aef5c0b2c302faac81cd64326584c36bccdaafb527',
      params: { p304: 'pivotHigh', p312: 'pivotLow' },
    },
  ],
  [
    'amd-po3-with-live-edge-stats',
    {
      source: '7d6e8dd5a77e1d0be3d99edbe4175bf18a4929e1fd9d2c1f610946572904394e',
      compiled: 'a2b919d7fcb8bfabfe2aecaf5542f4c0352b306e97f7b0ab0448b71d01d731ff',
      params: { p336: 'closeEma' },
    },
  ],
]);

// Only the secondary parameter series is consumed by request.security.
// Keep the native provider, context, indexing, lookahead, gaps, TA and
// request.param semantics. No shared values, extra market reads or new bars.
type Context = {
  data: { open: unknown; close: unknown; high: unknown; low: unknown };
  get(value: unknown, offset: number): unknown;
  param(value: unknown, index: undefined, name: string): unknown;
  pine: {
    request: { param: Context['param'] };
    ta: {
      param: Context['param'];
      ema: Calculation;
      sma: Calculation;
      highest: Calculation;
      lowest: Calculation;
      pivothigh: Calculation;
      pivotlow: Calculation;
    };
    math: {
      __gt(a: unknown, b: unknown): boolean;
      __lt(a: unknown, b: unknown): boolean;
      avg(a: unknown, b: unknown): number;
      max(a: unknown, b: unknown): number;
      min(a: unknown, b: unknown): number;
    };
  };
};
type Calculation = (a: unknown, b: unknown, key: string) => unknown;
function secondary(id: string, expr: Expression) {
  return (c: Context) => {
    const { open, close, high, low } = c.data,
      { ta, request, math } = c.pine;
    const previous = (series: unknown) => c.get(series, 1);
    const ema = (period: number) => {
      const value = ta.ema(
        ta.param(close, undefined, 'source' + period),
        ta.param(period, undefined, 'length' + period),
        'ema' + period,
      );
      return previous(c.param(value, undefined, 'val' + period));
    };
    let result: unknown;
    switch (expr) {
      case 'ohlc':
        result = [open, close, high, low, previous(high), previous(low)];
        break;
      case 'previousDays':
        result = [previous(high), previous(low), previous(close), c.get(high, 2), c.get(low, 2)];
        break;
      case 'previousRange':
        result = [previous(high), previous(low)];
        break;
      case 'cloudState': {
        // mtfCalcState uses the fixed Donchian periods even in adaptive mode.
        const midpoint = (n: number) => {
          const bound = (kind: 'highest' | 'lowest', series: unknown) => {
            const key = kind + n;
            const v = ta[kind](
              ta.param(series, undefined, key + 'src'),
              ta.param(n, undefined, key + 'len'),
              key,
            );
            return Number.isFinite(v) ? v : c.get(series, 0);
          };
          return math.avg(bound('highest', high), bound('lowest', low));
        };
        const t = midpoint(9),
          k = midpoint(26),
          a = math.avg(t, k),
          b = midpoint(52),
          price = c.get(close, 0);
        const state =
          math.__gt(price, math.max(a, b)) && math.__gt(t, k)
            ? 1
            : math.__lt(price, math.min(a, b)) && math.__lt(t, k)
              ? -1
              : 0;
        result = previous(c.param(state, undefined, 'state'));
        break;
      }
      case 'previousClose':
        result = previous(close);
        break;
      case 'sma50':
        result = previous(
          c.param(
            ta.sma(ta.param(close, undefined, 'source50'), ta.param(50, undefined, 'length50'), 'sma50'),
            undefined,
            'val50',
          ),
        );
        break;
      case 'current20':
      case 'current50': {
        const length = expr === 'current20' ? 20 : 50;
        result = ta.ema(
          ta.param(close, undefined, 'source' + length),
          ta.param(length, undefined, 'length' + length),
          'ema' + length,
        );
        break;
      }
      case 'ema21':
        result = ema(21);
        break;
      case 'ema50':
        result = ema(50);
        break;
      case 'emaPair':
        result = [ema(12), ema(26)];
        break;
      case 'closeEma':
        result = [previous(close), ema(50)];
        break;
      case 'emaClose':
        result = [ema(50), previous(close)];
        break;
      case 'trend':
        result = math.__gt(previous(close), ema(200));
        break;
      case 'pivotHigh':
      case 'pivotLow': {
        const value = ta[expr === 'pivotHigh' ? 'pivothigh' : 'pivotlow'](
          ta.param(3, undefined, 'left'),
          ta.param(3, undefined, 'right'),
          'pivot',
        );
        result = previous(c.param(value, undefined, 'val'));
        break;
      }
    }
    request.param(result, undefined, id);
  };
}

// p815's generated slice re-runs the chart UI, all inputs and unrelated
// studies on every 4h bar. Compile the exact author's stateful function
// in isolation only for the pinned no-override program. Reuse code, never
// Pine state. Retain the original slice if the compiler or source drifts.
type IctContext = { params: Record<string, unknown> };
type IctSlice = (c: IctContext) => Promise<void>;
let cachedStructure: IctSlice | undefined;
// In this pinned revision webhookInput is read only by the alert
// serialization at the end of the primary program. Preserve the input
// on that program. Any calculation override must still take the full path.
function ictCalculationDefaults(job: WorkerJob) {
  return Object.entries(job.inputs ?? {}).every(
    ([key, value]) => key === 'webhookInput' && typeof value === 'boolean',
  );
}

function structure(source: string): IctSlice | undefined {
  if (cachedStructure) return cachedStructure;
  try {
    const body = source.slice(
      source.indexOf('htfEngine(int'),
      source.indexOf('float zoneAtr      = nz(ta.atr'),
    );
    const call = source.split('\n').find((l) => l.startsWith('[hTrend,'));
    if (!body || !call) return;
    const compact = [
      '//@version=6',
      'indicator("HTF")',
      'int HTF_SCAN_BARS = 200',
      'float THIN_ZONE_ATR = 0.1',
      'htfInput = "240"',
      'htfLenInput = 5',
      'atrLenInput = 50',
      'obMaxAtrInput = 1.5',
      body,
      call,
      'plot(hTrend)',
    ].join('\n');
    const table = new Indicator(compact).prepare().ltfSlices;
    const key = 'p38';
    const fn = table && Reflect.get(table, key);
    if (
      typeof fn !== 'function' ||
      createHash('sha256').update(String(fn)).digest('hex') !==
        '9d4aacd6eb05aebeccc9ea65c0343fe873623bff37a41ea32617bde38b1564a9'
    )
      return;
    cachedStructure = async (c) => {
      // Keep exactly one enumerable history during PineTS's bar shift.
      if (Object.hasOwn(c.params, 'p815')) {
        c.params[key] = c.params.p815;
        delete c.params.p815;
      }
      await fn(c);
      c.params.p815 = c.params[key];
      delete c.params[key];
    };
    return cachedStructure;
  } catch {
    return;
  }
}

function matches(compiled: PreparedScript, plan: Plan) {
  const entries = Object.entries(compiled.ltfSlices ?? {});
  if (entries.length !== Object.keys(plan.params).length) return false;
  const hash = createHash('sha256');
  for (const [id, body] of entries) {
    if (!Object.hasOwn(plan.params, id) || typeof body !== 'function') return false;
    hash.update(id).update(Function.prototype.toString.call(body));
  }
  return hash.digest('hex') === plan.compiled;
}

// The pool attaches a close only to a real ETH Paper bar. Same expression
// pins for single-frame and shared closes, never a forming window or chart.
function verifiedClose(job: WorkerJob) {
  const at = job.ethQuarterClose ?? job.ethLiveClose;
  const span = TF_SECONDS[job.tf] * 1000;
  return (
    !!at &&
    Number.isSafeInteger(at) &&
    at > 0 &&
    (job.ethQuarterClose === undefined || at % 900000 === 0) &&
    (job.ethLiveClose === undefined || job.ethQuarterClose === undefined) &&
    ['1m', '3m', '5m', '15m', '30m'].includes(job.tf) &&
    at % span === 0 &&
    job.bars.length === 1000 &&
    job.bars.at(-1)?.time === at - span
  );
}

/** Give this run a private view of the prepared script. Neither the shared
 * Indicator nor its compiled primary or secondary code is mutated. */
export function quarterProgram(job: WorkerJob, program: Indicator | string) {
  if (
    !verifiedClose(job) ||
    job.symbol !== 'ETHUSD' ||
    !(program instanceof Indicator) ||
    job.footprints ||
    job.ledger ||
    job.tailBars !== 3 ||
    program.source !== velaChartSource(job.scannerId, job.source, job.tf)
  )
    return program;
  const plan = plans.get(job.scannerId);
  if (
    !plan ||
    (plan.defaultsOnly && Object.keys(job.inputs ?? {}).length > 0) ||
    createHash('sha256').update(job.source).digest('hex') !== plan.source
  )
    return program;
  const runtimePlan =
    job.scannerId === 'ict-structure-engine' ? { ...plan, compiled: ictCompiled[job.tf] } : plan;
  const view: Indicator = Object.create(program);
  view.prepare = (opts: Parameters<Indicator['prepare']>[0]) => {
    const full = program.prepare(opts);
    if (!matches(full, runtimePlan)) return full;
    const htf =
      job.scannerId === 'ict-structure-engine' && ictCalculationDefaults(job)
        ? structure(job.source)
        : undefined;
    const slices = Object.fromEntries(
      Object.entries(plan.params).map(([key, op]) => [
        key,
        op === 'original' ? (htf ?? Reflect.get(full.ltfSlices!, key)) : secondary(key, op),
      ]),
    );
    // The library types this as an array, but keys it by expression name.
    return { ...full, ltfSlices: slices as unknown as PreparedScript['ltfSlices'] };
  };
  return view;
}

// PineTS rebuilds this identical ICU formatter for each session and date
// component on every candle. This scope is entered only in the isolated
// single-job Pine worker. Nothing is installed on the execution/API thread.
// Cache the native formatter, never the UTC offset or the formatted time.
export async function ictWorkerClock<T>(job: WorkerJob, run: () => Promise<T>): Promise<T> {
  if (
    job.scannerId !== 'ict-structure-engine' ||
    job.symbol !== 'ETHUSD' ||
    !verifiedClose(job) ||
    job.ledger ||
    job.footprints ||
    job.tailBars !== 3 ||
    job.bars.length !== 1000 ||
    !ictCalculationDefaults(job) ||
    createHash('sha256').update(job.source).digest('hex') !== plans.get(job.scannerId)?.source
  )
    return run();
  const Native = Intl.DateTimeFormat;
  let clock: Intl.DateTimeFormat | undefined;
  const scoped: typeof Native = new Proxy(Native, {
    construct(target, args, newTarget) {
      const [locale, o] = args;
      if (
        newTarget === scoped &&
        args.length === 2 &&
        locale === 'en-US' &&
        o?.timeZone === 'America/New_York' &&
        o.year === 'numeric' &&
        o.month === 'numeric' &&
        o.day === 'numeric' &&
        o.hour === 'numeric' &&
        o.minute === 'numeric' &&
        o.second === 'numeric' &&
        o.weekday === 'short' &&
        o.hour12 === false &&
        Object.getPrototypeOf(o) === Object.prototype &&
        Object.keys(o).join() === 'timeZone,year,month,day,hour,minute,second,weekday,hour12'
      )
        return (clock ??= Object.freeze(new Native(locale, o)));
      return Reflect.construct(target, args, newTarget);
    },
  });
  Intl.DateTimeFormat = scoped;
  try {
    return await run();
  } finally {
    Intl.DateTimeFormat = Native;
  }
}
