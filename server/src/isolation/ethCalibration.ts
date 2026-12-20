// Only a dated aggregate snapshot crosses from offline diagnostics to the read-only API.
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import type { Extension } from '../api/extensions.ts';

const amount = (x: unknown) => {
  assert(typeof x === 'number' && Number.isFinite(x));
  return x;
};
const count = (x: unknown) => {
  const n = amount(x);
  assert(Number.isSafeInteger(n) && n >= 0);
  return n;
};
function slug(s: unknown) {
  assert(typeof s === 'string' && /^[a-z0-9][a-z0-9-]{0,99}$/.test(s));
  return s;
}
function summary(value: unknown) {
  assert(value && typeof value === 'object' && 'key' in value);
  return value as Record<string, unknown>;
}
function cell(value: unknown) {
  assert(value && typeof value === 'object');
  const c = value as Record<string, unknown>;
  assert(Array.isArray(c.entries) && Array.isArray(c.exits));
  const n = count(c.count),
    tf = slug(c.tf);
  assert(['1m', '3m', '5m', '15m', '30m'].includes(tf));
  const entries = c.entries.map(summary).map((a) => {
    const skipped = count(a.skipped),
      available = count(a.available),
      missed = count(a.winnersMissed);
    assert(missed <= skipped && skipped <= available && available <= n);
    return { key: slug(a.key), skipped, available, missed, delta: amount(a.delta) };
  });
  const exits = c.exits
    .map(summary)
    .filter((a) => ['locked', '1m', '3m', '5m', 'donchian', 'atrClose'].includes(String(a.key)))
    .map((a) => {
      const paired = count(a.paired),
        changed = count(a.changed),
        stops = count(a.slAvoided),
        cut = count(a.winnersCut);
      assert(changed <= paired && paired + count(a.errors) === n && stops <= changed && cut <= changed);
      return {
        key: String(a.key),
        paired,
        changed,
        stops,
        cut,
        delta: amount(a.delta),
        stress: amount(a.stressDelta),
      };
    });
  assert(entries.some((a) => a.key === 'locked') && exits.some((a) => a.key === 'locked'));
  assert(
    c.policy == null
      ? n === 0 && c.train === 0
      : typeof c.policy === 'string' && /^[a-f0-9]{64}$/.test(c.policy),
  );
  return {
    scanner: slug(c.scanner),
    tf,
    policy: typeof c.policy === 'string' ? c.policy.slice(0, 10) : null,
    train: count(c.train),
    days: count(c.days),
    count: n,
    actual: amount(c.actual),
    stops: count(c.stops),
    entry: slug(c.entry),
    exit: typeof c.exit === 'string' && /^[a-z0-9+-]{1,24}$/.test(c.exit) ? c.exit : 'unknown',
    entries,
    exits,
  };
}
export function snapshot(input: unknown): import('../../../shared/ethCalibration.ts').EthCalibration {
  assert(input && typeof input === 'object');
  const report = input as Record<string, unknown>;
  assert(report.promotionEligible === false && Array.isArray(report.cells) && report.cells.length <= 512);
  const through = count(report.through),
    cut = count(report.cut);
  assert(cut > 0 && through > cut && through <= Date.now());
  const cells = report.cells.map(cell);
  assert(new Set(cells.map((c) => [c.scanner, c.tf, c.policy].join('/'))).size === cells.length);
  return { cut, through, cells };
}
export const calibrationRoutes: Extension = (add, app) => {
  if (!app.db.readOnly || !app.ethScalpingOnly) return;
  let report: ReturnType<typeof snapshot> | null = null;
  const file = process.env.VNEDGE_ETH_CALIBRATION;
  if (file)
    try {
      assert(statSync(file).size <= 2 * 1024 * 1024);
      report = snapshot(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      console.warn('ETH Paper calibration snapshot unavailable');
    }
  add('GET', '/api/paper/eth/calibration', () => {
    const cfg = app.config.get();
    return cfg.runtimeProfile === 'eth-scalping' &&
      cfg.execution.mode === 'paper' &&
      cfg.execution.allowProduction === false
      ? report
      : null;
  });
};
