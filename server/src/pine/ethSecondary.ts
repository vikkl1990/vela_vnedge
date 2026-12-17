import { createHash } from 'node:crypto';
import { Indicator, type PreparedScript } from 'pinets';
import { TF_SECONDS } from '../config.ts';
import type { WorkerJob } from './worker.ts';

// PineTS 0.13.1 runs the statements leading to each security call again
// on the secondary series. These expressions depend only on OHLC and literal
// parameters. Pin both the source and every compiled secondary body. Changes
// to either, including a compiler update, use the ordinary indicator.
type Expression =
  | 'ohlc'
  | 'previousRange'
  | 'ema21'
  | 'ema50'
  | 'emaPair'
  | 'closeEma'
  | 'emaClose'
  | 'trend'
  | 'pivotHigh'
  | 'pivotLow';
type Plan = { source: string; compiled: string; params: Record<string, Expression> };
const plans = new Map<string, Plan>([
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
      source: '6c1a715557a4b97e88e531d49895dd1b3c696107477ef18521eca2a74fe31b0b',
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
    ta: { param: Context['param']; ema: Calculation; pivothigh: Calculation; pivotlow: Calculation };
    math: { __gt(a: unknown, b: unknown): boolean };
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
      case 'previousRange':
        result = [previous(high), previous(low)];
        break;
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

/** Give this run a private view of the prepared script. Neither the shared
 * Indicator nor its compiled primary or secondary code is mutated. */
export function quarterProgram(job: WorkerJob, program: Indicator | string) {
  const at = job.ethQuarterClose,
    span = TF_SECONDS[job.tf] * 1000;
  if (
    !at ||
    at % 900000 !== 0 ||
    job.symbol !== 'ETHUSD' ||
    !(program instanceof Indicator) ||
    job.footprints ||
    job.ledger ||
    job.tailBars !== 3 ||
    job.bars.length !== 1000 ||
    !['1m', '3m', '5m', '15m', '30m'].includes(job.tf) ||
    at % span !== 0 ||
    job.bars.at(-1)!.time !== at - span ||
    program.source !== job.source
  )
    return program;
  const plan = plans.get(job.scannerId);
  if (!plan || createHash('sha256').update(job.source).digest('hex') !== plan.source) return program;
  const view: Indicator = Object.create(program);
  view.prepare = (opts: Parameters<Indicator['prepare']>[0]) => {
    const full = program.prepare(opts);
    if (!matches(full, plan)) return full;
    const slices = Object.fromEntries(
      Object.entries(plan.params).map(([key, op]) => [key, secondary(key, op)]),
    );
    // The library types this as an array, but keys it by expression name.
    return { ...full, ltfSlices: slices as unknown as PreparedScript['ltfSlices'] };
  };
  return view;
}
