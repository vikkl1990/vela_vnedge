import { WILLY_CONTRACTS, willyContract, willyNativeProfileId } from '../../../shared/willyContracts.ts'
import type { JournalRow } from '../api/journal.ts'
import { isNum } from './format.ts'
import { tfMs } from './timeframes.ts'

/** Research plans that trade a script with the script's own entry, stop and targets. */
export const AUTHOR_PLAN_PREFIX = 'plan:author-'
/** The script the workspace reads first. */
export const DEFAULT_LIFECYCLE_SCRIPT = 'liquidity-trail-matrix-atr-maker'

type PlanRow = Pick<JournalRow, 'scannerId' | 'sourceScannerId' | 'symbol' | 'tf'>
export interface PlanCohort {
  id: string
  sourceScannerId: string
}

/**
 * The scanner a plan trade was read from. The journal reports it from the plan snapshot and falls back to the
 * plan's own id when the snapshot has none; then the chart cohort with the same id supplies it.
 */
export function planSource(row: PlanRow, cohorts: readonly PlanCohort[] = []): string | null {
  const own = row.sourceScannerId
  if (own && !own.startsWith('plan:')) return own
  return cohorts.find((cohort) => cohort.id === row.scannerId)?.sourceScannerId ?? null
}

const isAuthorPlan = (row: PlanRow, symbol: string, tf: string) =>
  row.scannerId.startsWith(AUTHOR_PLAN_PREFIX) && row.symbol === symbol && row.tf === tf

/** True when some author plan row does not name its source, so the cohort list is needed to place it. */
export function needsCohorts(rows: readonly PlanRow[], symbol: string, tf: string): boolean {
  return rows.some((row) => isAuthorPlan(row, symbol, tf) && planSource(row) === null)
}

/**
 * Whether every loaded plan row could be placed: 'waiting' while the plan list that places unnamed rows is on
 * its way, 'partial' when it did not load, so figures over the placed rows are not presented as the whole.
 */
export function planPlacement(
  unplaced: boolean,
  cohortsLoaded: boolean,
  cohortsFailed: boolean,
): 'placed' | 'waiting' | 'partial' {
  if (!unplaced || cohortsLoaded) return 'placed'
  return cohortsFailed ? 'partial' : 'waiting'
}

/** Only author plans of Willy Algo scripts on this market and frame; controls and other research arms are dropped. */
export function authorWillyRows<T extends PlanRow>(
  rows: readonly T[],
  symbol: string,
  tf: string,
  cohorts: readonly PlanCohort[] = [],
): T[] {
  return rows.filter(
    (row) => isAuthorPlan(row, symbol, tf) && willyContract(planSource(row, cohorts) ?? undefined),
  )
}

/** The script's published name for a plan row. */
export function planScriptName(row: PlanRow, cohorts: readonly PlanCohort[] = []): string {
  return willyContract(planSource(row, cohorts) ?? undefined)?.name ?? row.scannerId
}

export interface PlanStats {
  closed: number
  /** Sum over trades whose accounting is final; null when there is none. */
  net: number | null
  /** Percent of final trades that ended above zero, as the journal counts it. */
  winRate: number | null
  /** Closed trades whose net is not final yet. */
  pending: number
}

/** Headline numbers from exactly the closed plan trades given. */
export function planStats(rows: readonly Pick<JournalRow, 'net' | 'accountingPending'>[]): PlanStats {
  const known = rows.filter((row) => !row.accountingPending && isNum(row.net))
  const wins = known.filter((row) => row.net! > 0).length
  return {
    closed: rows.length,
    net: known.length ? known.reduce((sum, row) => sum + row.net!, 0) : null,
    winRate: known.length ? (wins / known.length) * 100 : null,
    pending: rows.length - known.length,
  }
}

interface ScanConfig {
  timeframes?: readonly string[]
  scanners?: Record<
    string,
    { enabled?: boolean; symbols?: readonly string[] | null; timeframes?: readonly string[] | null }
  >
}

/**
 * The frames on which enabled scanners run this market: a scanner's explicit pairs, else its own symbols over its
 * timeframes (or the configured fallback). Null when the configuration names none, so nothing is claimed.
 */
export function scannedFrames(config: ScanConfig | undefined, symbol: string): string[] | null {
  if (!config?.scanners) return null
  const frames = new Set<string>()
  for (const scanner of Object.values(config.scanners)) {
    if (!scanner?.enabled) continue
    const pairs = (scanner as { pairs?: unknown }).pairs
    if (Array.isArray(pairs)) {
      for (const pair of pairs as { symbol?: unknown; tf?: unknown }[])
        if (pair?.symbol === symbol && typeof pair.tf === 'string') frames.add(pair.tf)
    } else if (scanner.symbols?.includes(symbol))
      for (const tf of scanner.timeframes ?? config.timeframes ?? []) frames.add(tf)
  }
  return frames.size ? [...frames].sort((a, b) => tfMs(a) - tfMs(b)) : null
}

/** "15m", "5m and 15m", "1m, 5m and 15m". */
export function frameList(frames: readonly string[]): string {
  return frames.length < 2 ? frames.join('') : `${frames.slice(0, -1).join(', ')} and ${frames.at(-1)}`
}

/** Position count ceilings: 0 switches the ceiling off in this product, it does not forbid positions. */
export function positionCap(value: number | null | undefined): string {
  if (!isNum(value)) return '—'
  return value === 0 ? 'No cap' : String(value)
}

export interface LifecycleScript {
  id: string
  name: string
}

/** The scripts whose own trade lifecycle the server can replay, by name. */
export const LIFECYCLE_SCRIPTS: LifecycleScript[] = WILLY_CONTRACTS.filter(
  (contract) => willyNativeProfileId(contract.scannerIds[0]) !== null,
)
  .map((contract) => ({
    id: (contract.scannerIds as readonly string[]).includes(DEFAULT_LIFECYCLE_SCRIPT)
      ? DEFAULT_LIFECYCLE_SCRIPT
      : contract.scannerIds[0],
    name: contract.name,
  }))
  .sort((a, b) => a.name.localeCompare(b.name))

/** The script a link asks for, when it is one of the replayable scripts; otherwise the default. */
export function lifecycleScript(requested: string | null | undefined): LifecycleScript {
  const contract = requested ? willyContract(requested) : undefined
  return (
    (contract && LIFECYCLE_SCRIPTS.find((script) => willyContract(script.id) === contract)) ||
    LIFECYCLE_SCRIPTS.find((script) => script.id === DEFAULT_LIFECYCLE_SCRIPT) ||
    LIFECYCLE_SCRIPTS[0]
  )
}

/** A replay changes only when a bar closes: once per bar, and never faster than every 30 seconds. */
export function lifecycleRefetchMs(tf: string): number {
  const bar = tfMs(tf)
  return Math.max(30_000, Number.isFinite(bar) ? bar : 0)
}
