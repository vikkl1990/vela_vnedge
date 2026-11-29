import type { Db } from '../db.ts';
import type { AppConfig } from '../config.ts';
import type { ScannerRegistry } from '../scanners/registry.ts';
import { loadChartSource } from '../scanners/chartWindows.ts';
import { chartReadingHash } from '../scanners/chartReceipts.ts';
import { sourceHash } from '../paper/fingerprint.ts';
import { planScannerId, type ExecutionPlanSnapshot } from '../paper/executionPlans.ts';
import { validChartCohort, type ChartCohort } from '../../../shared/chartVerification.ts';

export function chartCohort(p: ExecutionPlanSnapshot): ChartCohort {
  return {
    planId: p.id,
    revision: p.revision,
    signature: p.signature,
    sourceScannerId: p.sourceScannerId,
    symbol: p.symbol,
    tf: p.tf,
  };
}
function snapshot(db: Db, id: string) {
  const row = db.get<{ snapshot: string }>(
    'SELECT snapshot FROM execution_plan_cohorts WHERE scanner_id=?',
    id,
  );
  if (!row) throw Error('Unknown comparison cohort; wait for its first source scan');
  const p = JSON.parse(row.snapshot) as ExecutionPlanSnapshot;
  if (
    planScannerId(p) !== id ||
    !p.sourceHash ||
    !p.reading ||
    !p.symbol ||
    !p.tf ||
    !validChartCohort(chartCohort(p))
  )
    throw Error('Incomplete comparison cohort');
  return p;
}
/** Read frozen cohort inputs/reading. Never resolve a candidate from today's base config. */
export function chartSource(db: Db, registry: Pick<ScannerRegistry, 'get'>, cfg: AppConfig, id: string) {
  const p = id.startsWith('plan:') ? snapshot(db, id) : null;
  const s = registry.get(p?.sourceScannerId ?? id);
  if (!s && !p) throw Error('Unknown scanner');
  const captured = p
    ? (loadChartSource(db, p.sourceHash!) ??
      db.get<{ source: string }>('SELECT source FROM scanner_source_versions WHERE hash=?', p.sourceHash)
        ?.source)
    : undefined;
  const executable = captured ?? s?.patched;
  if (!executable || (p && sourceHash(executable) !== p.sourceHash))
    throw Error('Comparison source changed; frozen source unavailable');
  const read = p ? p.reading : cfg.scanners[id];
  return {
    id,
    name: p
      ? `${s?.name ?? p.sourceScannerId} · ${p.comparison?.role ?? 'research'} · ${p.id} v${p.revision}`
      : s!.name,
    source: p ? executable : s!.source,
    patched: executable,
    patches: p ? [] : s!.patches,
    overlay: s?.overlay,
    sourceHash: sourceHash(executable),
    readingHash: chartReadingHash(id, read ?? undefined),
    inputs: read?.inputs ?? {},
    timezone: read?.timezone ?? 'UTC',
    ...(p ? { cohort: chartCohort(p) } : {}),
  };
}
/** Explicit cohort IDs, including retired versions; no "latest candidate" alias. */
export function chartCohorts(db: Db, symbol: string, tf: string) {
  const exists = db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_plan_cohorts'");
  if (!exists) return [];
  return db
    .all<{ scanner_id: string; snapshot: string }>(
      'SELECT scanner_id,snapshot FROM execution_plan_cohorts WHERE symbol=? AND tf=? ORDER BY first_at DESC',
      symbol,
      tf,
    )
    .flatMap((row) => {
      try {
        const p = JSON.parse(row.snapshot) as ExecutionPlanSnapshot;
        if (!p.readingOverride || !p.reading || !p.sourceHash || planScannerId(p) !== row.scanner_id)
          return [];
        return [
          {
            id: row.scanner_id,
            label: p.label ?? p.id,
            role: p.comparison?.role ?? 'research',
            ...chartCohort(p),
          },
        ];
      } catch {
        return [];
      }
    });
}
