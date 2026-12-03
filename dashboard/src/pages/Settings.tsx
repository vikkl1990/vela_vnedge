import { useMemo, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useConfig, useConfigDefaults, useMarkets, useStats, useUpdateConfig } from '../api/queries'
import type { ConfigPatch } from '../api/types'
import { useAuth } from '../auth/AuthGate'
import { Disclosure } from '../components/Disclosure'
import {
  Callout,
  ChipSelect,
  ConfirmDialog,
  ErrorState,
  Loading,
  PageHeader,
  Pill,
  Section,
  SymbolPicker,
} from '../components/kit'

import { DeltaConnectionPanel } from '../components/DeltaConnectionPanel'
import { TelegramConnectionPanel } from '../components/TelegramConnectionPanel'
import { CostAudit } from '../components/ExecutionPlans'
import { MEASURED } from '../lib/measured'
import { DELTA_TIMEFRAMES } from '../lib/timeframes'
import { useToast } from '../lib/toast'
import '../styles/pages/settings.css'

/**
 * Decision 119: every number the system runs on, grouped by what it can cost, each shown against the value the
 * decisions log measured. A change to a high-risk section is listed back, with the decision it overrides, before
 * it is saved. The server validates every patch; this page sends only the paths that changed.
 */

type Risk = 'high' | 'medium' | 'low'
const RISK_LABEL: Record<Risk, string> = {
  high: 'can lose money',
  medium: 'changes what trades',
  low: 'housekeeping',
}
const RISK_TONE: Record<Risk, 'danger' | 'warn' | 'muted'> = { high: 'danger', medium: 'warn', low: 'muted' }

interface FieldDef {
  path: string
  label: string
  kind: 'number' | 'bool' | 'select' | 'tfs'
  step?: string
  hint?: string
  options?: Array<[string, string]>
  validate?: (v: unknown) => string | null
}
interface Section {
  key: string
  title: string
  risk: Risk
  intro: string
  fields: FieldDef[]
}

const num = (lo: number, hi: number) => (v: unknown) =>
  typeof v === 'number' && v >= lo && v <= hi ? null : `${lo} – ${hi}`
const SECTIONS: Section[] = [
  {
    key: 'funding',
    title: 'Funding protection · paper',
    risk: 'high',
    intro:
      'Experimental budgets, not an optimized strategy. Uses fresh current funding estimates and fresh exit quotes. Blocks costly entries and closes paying positions before settlement. Off by default pending forward evaluation. Exchange execution is not supported.',
    fields: [
      { path: 'paper.fundingGuard.enabled', label: 'Enable funding protection', kind: 'bool' },
      {
        path: 'paper.fundingGuard.leadMinutes',
        label: 'Minutes before settlement',
        kind: 'number',
        validate: num(1, 60),
      },
      {
        path: 'paper.fundingGuard.maxAgeSec',
        label: 'Maximum funding age (seconds)',
        kind: 'number',
        validate: num(10, 600),
      },
      {
        path: 'paper.fundingGuard.scalpMaxR',
        label: 'Scalp funding budget (R)',
        kind: 'number',
        step: '0.01',
        validate: num(0.01, 2),
      },
      {
        path: 'paper.fundingGuard.swingMaxR',
        label: 'Swing funding budget (R)',
        kind: 'number',
        step: '0.01',
        validate: num(0.01, 2),
      },
    ],
  },
  {
    key: 'sizing',
    title: 'Account and sizing',
    risk: 'high',
    intro:
      'Size follows the selected mode. Margin funds exposure; the separate stop-risk cap limits modeled loss. R uses each trade’s actual initial modeled risk.',
    fields: [
      {
        path: 'paper.sizingMode',
        label: 'Active sizing mode',
        kind: 'select',
        options: [
          ['margin', 'Fixed margin'],
          ['risk', 'Risk budget'],
          ['quality', 'Quality-based leverage'],
        ],
      },
      {
        path: 'paper.marginPerTrade',
        label: 'Margin budget per trade (USD)',
        kind: 'number',
        validate: num(0.01, 1e9),
      },
      {
        path: 'paper.marginLeverage.base',
        label: 'Base margin leverage',
        kind: 'number',
        validate: num(1, 200),
      },
      {
        path: 'paper.marginLeverage.strong',
        label: 'Strong-record margin leverage',
        kind: 'number',
        validate: num(1, 200),
      },
      {
        path: 'paper.marginLeverage.weak',
        label: 'Weak-record margin leverage',
        kind: 'number',
        validate: num(1, 200),
      },
      {
        path: 'paper.maxStopLossPct',
        label: 'Modeled stop-risk cap (% of equity)',
        kind: 'number',
        hint: 'applies in every sizing mode; actual gap losses can exceed the model',
        validate: num(0, 100),
      },
      {
        path: 'paper.initialEquity',
        label: 'Initial equity (USD)',
        kind: 'number',
        step: '100',
        validate: num(1, 1e9),
      },
      {
        path: 'paper.riskPerTradePct',
        label: 'Risk per trade (% of equity)',
        kind: 'number',
        step: '0.1',
        validate: num(0.01, 100),
      },
      {
        path: 'paper.maxLeverage',
        label: 'Max leverage',
        kind: 'number',
        step: '1',
        hint: "or the market's own ceiling, whichever is lower",
        validate: num(1, 200),
      },
      {
        path: 'paper.maxOpenPositions',
        label: 'Max open positions (engine)',
        kind: 'number',
        step: '1',
        hint: '0 removes this count limit; margin and all other risk checks still apply',
        validate: num(0, 500),
      },
      {
        path: 'risk.maxPositionsTotal',
        label: 'Max open positions (risk layer)',
        kind: 'number',
        step: '1',
        hint: '0 removes this count limit; margin and all other risk checks still apply',
        validate: num(0, 500),
      },
      {
        path: 'risk.maxPositionsPerSymbol',
        label: 'Positions per market',
        kind: 'number',
        step: '1',
        hint: '0 removes this count limit; margin and all other risk checks still apply',
        validate: num(0, 20),
      },
      {
        path: 'risk.perScannerMaxPositions',
        label: 'Positions per scanner',
        kind: 'number',
        step: '1',
        validate: num(1, 50),
      },
      { path: 'paper.liquidation', label: 'Model isolated-margin liquidation', kind: 'bool' },
    ],
  },
  {
    key: 'limits',
    title: 'Loss limits and guards',
    risk: 'high',
    intro: 'The kill switches and the guards against re-entering a loss.',
    fields: [
      { path: 'risk.enabled', label: 'Risk layer on', kind: 'bool' },
      {
        path: 'risk.maxDailyLossPct',
        label: 'Daily loss limit (% of equity)',
        kind: 'number',
        step: '0.5',
        validate: num(0.5, 100),
      },
      {
        path: 'risk.maxWeeklyLossPct',
        label: 'Weekly loss limit (%)',
        kind: 'number',
        step: '0.5',
        validate: num(0.5, 100),
      },
      {
        path: 'risk.reentryCooldownMinutes',
        label: 'Pair cooldown after a stop (min)',
        hint: 'Shared by every scanner and both directions on the stopped market. Pending fills are checked again. Zero disables it.',
        kind: 'number',
        step: '5',
        validate: num(0, 1440),
      },
      {
        path: 'risk.burstWindowSec',
        label: 'Burst guard window (s)',
        kind: 'number',
        step: '10',
        hint: 'one entry per side inside the window',
        validate: num(0, 3600),
      },
    ],
  },
  {
    key: 'costs',
    title: 'Costs and fills',
    risk: 'high',
    intro:
      'Delta product-specific maker/taker rates take precedence. The rates below are fallbacks when product rates are unavailable. Tax applies to commission. Admission reserves full costs; an eligible closing fill may receive the verified scalper waiver.',
    fields: [
      {
        path: 'paper.feeRatePct',
        label: 'Fallback taker fee (%)',
        kind: 'number',
        step: '0.01',
        validate: num(0, 5),
      },
      {
        path: 'paper.makerFeeRatePct',
        label: 'Fallback maker fee (%)',
        kind: 'number',
        step: '0.01',
        validate: num(0, 5),
      },
      {
        path: 'paper.feeTaxPct',
        label: 'Tax on fees (%)',
        kind: 'number',
        step: '1',
        hint: 'GST',
        validate: num(0, 100),
      },
      {
        path: 'paper.slippageBps',
        label: 'Fallback slippage (bps)',
        kind: 'number',
        step: '1',
        hint: 'used when no executable quote is available; quoted fills use their separate impact setting',
        validate: num(0, 1000),
      },
      {
        path: 'paper.minRiskFeeRatio',
        label: 'Stop must cover this many round trips',
        kind: 'number',
        step: '0.5',
        hint: '0 turns the cost rule off',
        validate: num(0, 50),
      },
      { path: 'paper.requireQuote', label: 'Require an executable quote to enter', kind: 'bool' },
    ],
  },
  {
    key: 'gates',
    title: 'Gates',
    risk: 'high',
    intro:
      'The regime and market gates every entry must clear. The efficiency floor is the one filter that measured as paying.',
    fields: [
      { path: 'risk.regime.enabled', label: 'Regime gate on', kind: 'bool' },
      {
        path: 'risk.regime.minEr',
        label: 'Efficiency ratio floor (20 bars)',
        kind: 'number',
        step: '0.05',
        hint: '0 = off',
        validate: num(0, 1),
      },
      {
        path: 'risk.regime.minAtrPct',
        label: 'ATR floor (% of price)',
        kind: 'number',
        step: '0.05',
        validate: num(0, 10),
      },
      { path: 'risk.regime.noWeekend', label: 'No entries on weekends', kind: 'bool' },
      { path: 'risk.marketGate.enabled', label: 'Market gate on', kind: 'bool' },
      {
        path: 'risk.marketGate.minTurnoverUsd',
        label: 'Turnover floor (USD, 24 h)',
        kind: 'number',
        step: '10000',
        validate: num(0, 1e9),
      },
      {
        path: 'risk.marketGate.maxBookCostPct',
        label: 'Max book cost (% round trip)',
        kind: 'number',
        step: '0.01',
        validate: num(0, 5),
      },
      {
        path: 'risk.marketGate.freshDepth',
        label: 'Fresh depth at actual entry quantity',
        kind: 'bool',
        hint: 'Rechecks integer contract size before admission and pending fills. Stale or missing depth blocks entry.',
      },
      {
        path: 'risk.marketGate.probeNotionalUsd',
        label: 'Probe notional (USD)',
        kind: 'number',
        step: '50',
        hint: 'Cached screening probe. When fresh depth is enabled, entry checks use actual contract quantity.',
        validate: num(100, 1e6),
      },
    ],
  },
  {
    key: 'exits',
    title: 'Exits',
    risk: 'medium',
    intro:
      'Where the stop sits when a script publishes none, how the trail and the floor move it, and the targets.',
    fields: [
      {
        path: 'paper.fallbackAtrSl',
        label: 'Fallback stop (× ATR)',
        kind: 'number',
        step: '0.1',
        validate: num(0.1, 10),
      },
      {
        path: 'paper.scriptDisasterStopAtr',
        label: 'Disaster stop under exit mode script (× ATR)',
        kind: 'number',
        step: '0.5',
        validate: num(0.5, 10),
      },
      {
        path: 'paper.trailAfterR',
        label: 'Trail arms at (R)',
        kind: 'number',
        step: '0.1',
        hint: '0 = no trail',
        validate: num(0, 20),
      },
      {
        path: 'paper.trailGiveBackPct',
        label: 'Trail gives back (% of peak)',
        kind: 'number',
        step: '5',
        validate: num(0, 95),
      },
      {
        path: 'paper.floorAtR',
        label: 'Floor arms at (R)',
        kind: 'number',
        step: '0.1',
        hint: '0 = no floor',
        validate: num(0, 20),
      },
      {
        path: 'paper.floorKeepR',
        label: 'Floor keeps (R)',
        kind: 'number',
        step: '0.05',
        validate: num(0, 20),
      },
      { path: 'paper.breakEvenAfterTp1', label: 'Stop to break-even after TP1', kind: 'bool' },
      { path: 'paper.allowReversal', label: 'Opposite signal closes and flips', kind: 'bool' },
    ],
  },
  {
    key: 'incubator',
    title: 'Incubator',
    risk: 'medium',
    intro:
      'How the library becomes the fleet: the screen, the shadow book, the gate, the clocks. Copying is the one switch here that changes what the account trades: besides its own list, the account takes signals from shadow cells at a reduced size.',
    fields: [
      {
        path: 'incubator.mirror.enabled',
        label: 'Copy shadow cells: the account takes a shadow cell’s signals once the cell has a record',
        hint: 'A cell must pass the shared policy-compatible shadow evidence and copy eligibility checks. Pricing, liquidity and account risk checks still apply to each new entry. The fraction below scales requested base size; integer contracts, available capital and risk caps determine actual size. See Paper fleet on Overview.',
        kind: 'bool',
      },
      {
        path: 'incubator.mirror.pilot.sizeScale',
        label: 'Copy size: fraction of normal size',
        hint: 'Applies to copied, unallocated cells. Native allocations keep normal sizing. Paper mode only.',
        kind: 'number',
        step: '0.05',
        validate: num(0.01, 1),
      },
      {
        path: 'incubator.mirror.pilot.maxDailyEntries',
        label: 'Copy entries: daily cap (0 = no cap)',
        hint: 'Counts accepted order reservations, including later cancellations. At 0, entries are still counted but there is no pilot daily quota.',
        kind: 'number',
        step: '1',
        validate: num(0, 100),
      },
      {
        path: 'incubator.mirror.pilot.maxOpenPositions',
        label: 'Copy entries: open or pending cap (0 = account capacity)',
        hint: 'At 0, pilots share the account position and margin limits with native trades. No fixed scalp/swing allocation.',
        kind: 'number',
        step: '1',
        validate: num(0, 8),
      },
      { path: 'incubator.tfs', label: 'Screen timeframes', kind: 'tfs' },
      {
        path: 'incubator.maxShadow',
        label: 'Shadow book cap (pairs)',
        kind: 'number',
        step: '10',
        validate: num(1, 2000),
      },
      {
        path: 'incubator.promote.auto',
        label: 'Automatically promote qualified cells to paper',
        kind: 'bool',
        hint: 'Uses the existing forward-evidence gate. Does not promote experimental plans or place live exchange orders.',
      },
      {
        path: 'incubator.promote.reviewMinutes',
        label: 'Evidence review interval (minutes)',
        kind: 'number',
        step: '1',
        validate: num(5, 1440),
        hint: 'Fresh closed trades can trigger an earlier review, at most once every five minutes.',
      },
      {
        path: 'incubator.promote.maxFleet',
        label: 'Fleet cap (cells)',
        kind: 'number',
        step: '1',
        validate: num(1, 1000),
        hint: 'Applies only when promotion count limits are enabled. Execution risk limits always apply.',
      },
      {
        path: 'incubator.promote.countLimitsEnabled',
        label: 'Apply promotion count limits',
        kind: 'bool',
        hint: 'Turn off weekly, fleet, per-market and per-scanner allocation quotas. Forward evidence, available margin and execution risk limits remain required.',
      },
      {
        path: 'incubator.promote.maxPerWeek',
        label: 'Promotions per week',
        kind: 'number',
        step: '1',
        validate: num(0, 1000),
        hint: 'Applies only when promotion count limits are enabled.',
      },
      {
        path: 'incubator.promote.maxPerMarket',
        label: 'Live cells per market',
        kind: 'number',
        step: '1',
        validate: num(1, 1000),
        hint: 'Allocation quota only; applies when promotion count limits are enabled.',
      },
      {
        path: 'incubator.promote.maxPerScanner',
        label: 'Live cells per scanner',
        kind: 'number',
        step: '1',
        validate: num(1, 1000),
        hint: 'Allocation quota only; applies when promotion count limits are enabled.',
      },
      {
        path: 'incubator.gate.minTrades',
        label: 'Gate: shadow trades',
        kind: 'number',
        step: '1',
        validate: num(1, 500),
      },
      {
        path: 'incubator.gate.minDays',
        label: 'Gate: days',
        kind: 'number',
        step: '1',
        validate: num(0, 365),
      },
      {
        path: 'incubator.gate.minPfR',
        label: 'Gate: profit factor in R',
        kind: 'number',
        step: '0.05',
        validate: num(0.5, 10),
      },
      {
        path: 'incubator.gate.minAvgR',
        label: 'Gate: R per trade',
        kind: 'number',
        step: '0.05',
        validate: num(-1, 5),
      },
      {
        path: 'incubator.gate.minWeeks',
        label: 'Gate: positive weeks judged from (weeks)',
        kind: 'number',
        step: '1',
        validate: num(0, 12),
      },
      {
        path: 'incubator.gate.staleDays',
        label: 'Stale shadow pair after (days, 15m)',
        kind: 'number',
        step: '1',
        validate: num(1, 365),
      },
      {
        path: 'incubator.demote.silentDays',
        label: 'Silent live cell after (days)',
        kind: 'number',
        step: '1',
        validate: num(0, 365),
      },
      {
        path: 'incubator.demote.marketOutDays',
        label: 'Execution market refused for (days)',
        hint: 'Existing pairs use the execution market gate, not the promotion turnover floor. Missing or stale data does not establish an execution-refusal streak.',
        kind: 'number',
        step: '1',
        validate: num(1, 60),
      },
      {
        path: 'incubator.demote.costStarvedRefusals',
        label: 'Cost-rule refusals that propose demotion',
        kind: 'number',
        step: '1',
        validate: num(0, 1000),
      },
    ],
  },
  {
    key: 'model',
    title: 'Model',
    risk: 'low',
    intro:
      'A zero probability threshold disables the ML entry gate. Sizing can use the model independently. Review current evidence on Learn before changing either setting.',
    fields: [
      {
        path: 'ml.minProb',
        label: 'Refuse entries under P(win)',
        kind: 'number',
        step: '0.05',
        hint: '0 = no gate',
        validate: num(0, 0.95),
      },
      { path: 'ml.useAsScore', label: 'Use P(win) as the score for sizing', kind: 'bool' },
    ],
  },
  {
    key: 'data',
    title: 'Market data',
    risk: 'low',
    intro:
      'What the live engine subscribes to and how far back it warms up. Changing symbols or timeframes re-subscribes the feed.',
    fields: [
      {
        path: 'universe.mode',
        label: 'Symbol universe',
        kind: 'select',
        options: [
          ['list', 'Fixed list'],
          ['top', 'Top N Delta perpetuals by 24 h volume'],
          ['all', 'All live Delta perpetuals'],
        ],
      },
      { path: 'universe.top', label: 'Top N', kind: 'number', step: '1', validate: num(1, 300) },
      { path: 'timeframes', label: 'Timeframes', kind: 'tfs' },
      {
        path: 'historyBars',
        label: 'History bars (warm-up per symbol and timeframe)',
        kind: 'number',
        step: '100',
        validate: num(100, 20000),
      },
    ],
  },
  {
    key: 'autotune',
    title: 'Auto-tune',
    risk: 'low',
    intro: 'Off on the account since the incubator owns the fleet (decision 112).',
    fields: [
      { path: 'autoTune.enabled', label: 'Auto-tune on', kind: 'bool' },
      {
        path: 'autoTune.minTrades',
        label: 'Min trades per symbol',
        kind: 'number',
        step: '1',
        validate: num(1, 1000),
      },
      {
        path: 'autoTune.minProfitFactor',
        label: 'Min profit factor',
        kind: 'number',
        step: '0.1',
        validate: num(0, 10),
      },
      {
        path: 'autoTune.intervalHours',
        label: 'Re-tune every (hours)',
        kind: 'number',
        step: '1',
        validate: num(1, 168),
      },
    ],
  },
]

const getPath = (o: unknown, path: string): unknown =>
  path
    .split('.')
    .reduce<unknown>(
      (a, k) => (a && typeof a === 'object' ? (a as Record<string, unknown>)[k] : undefined),
      o,
    )
function setPath(o: Record<string, unknown>, path: string, v: unknown): Record<string, unknown> {
  const [head, ...rest] = path.split('.')
  const child = o[head]
  return {
    ...o,
    [head]: rest.length
      ? setPath(
          child && typeof child === 'object' ? (child as Record<string, unknown>) : {},
          rest.join('.'),
          v,
        )
      : v,
  }
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const show = (v: unknown) =>
  v === undefined || v === null
    ? 'unset'
    : Array.isArray(v)
      ? v.join(', ')
      : typeof v === 'boolean'
        ? v
          ? 'on'
          : 'off'
        : typeof v === 'number'
          ? Math.abs(v) >= 10_000
            ? v.toLocaleString()
            : String(v)
          : String(v)

export function Settings() {
  const { canTrade, isAdmin } = useAuth()
  const stats = useStats()
  const config = useConfig()
  const defaults = useConfigDefaults()
  const markets = useMarkets()
  const update = useUpdateConfig()
  const toast = useToast()
  const [draft, setDraft] = useState<Record<string, unknown> | null>(null)
  const [confirm, setConfirm] = useState(false)

  const server = config.data as unknown as Record<string, unknown> | undefined
  const form = draft ?? server
  const changes = useMemo(() => {
    if (!form || !server)
      return [] as Array<{ path: string; from: unknown; to: unknown; section: Section; field: FieldDef }>
    const out: Array<{ path: string; from: unknown; to: unknown; section: Section; field: FieldDef }> = []
    for (const sec of SECTIONS)
      for (const f of sec.fields) {
        const from = getPath(server, f.path),
          to = getPath(form, f.path)
        if (!same(from, to)) out.push({ path: f.path, from, to, section: sec, field: f })
      }
    return out
  }, [form, server])
  const errors = useMemo(() => {
    const e: Record<string, string> = {}
    if (!form) return e
    for (const sec of SECTIONS)
      for (const f of sec.fields) {
        const v = getPath(form, f.path)
        if (f.kind === 'number' && f.validate && v !== undefined && v !== null) {
          const p = f.validate(v)
          if (p) e[f.path] = p
        }
      }
    if (Array.isArray(getPath(form, 'timeframes')) && !(getPath(form, 'timeframes') as unknown[]).length)
      e.timeframes = 'Pick at least one timeframe'
    if (
      (getPath(form, 'universe.mode') ?? 'list') === 'list' &&
      !(getPath(form, 'symbols') as string[] | undefined)?.length
    )
      e.symbols = 'Pick at least one symbol'
    return e
  }, [form])
  const symbolOptions = useMemo(() => {
    const set = new Set<string>(config.data?.symbols ?? [])
    for (const m of markets.data ?? []) set.add(m.symbol)
    return Array.from(set)
  }, [config.data, markets.data])
  const dirty =
    changes.length > 0 ||
    (!!draft && !!server && !same(getPath(draft, 'symbols'), getPath(server, 'symbols')))
  const highRisk = changes.filter((c) => c.section.risk === 'high' || c.path === 'incubator.mirror.enabled')

  const navIds = useMemo(
    () => [
      ...SECTIONS.map((sec) => `settings-${sec.key}`),
      ...(isAdmin ? ['delta-connection', 'telegram-connection'] : []),
      'fee-audit',
      'scanner-overrides',
    ],
    [isAdmin],
  )
  const hash = useLocation().hash
  const navigate = useNavigate()
  const activeId = navIds.includes(hash.slice(1)) ? hash.slice(1) : navIds[0]
  const setActiveId = (id: string) => navigate({ hash: `#${id}` })

  if (config.isLoading && !config.data)
    return (
      <div className="page">
        <PageHeader title="Settings" subtitle="Loading the saved settings." />
        <Loading rows={8} />
      </div>
    )
  if (config.isError && !config.data)
    return <ErrorState error={config.error} onRetry={() => config.refetch()} />
  if (!form || !server) return <Loading rows={6} />

  const edit = (path: string, v: unknown) => setDraft(setPath(draft ?? server, path, v))
  const measuredFor = (path: string) => {
    const m = MEASURED[path]
    if (m) return { value: m.value, decision: m.decision, note: m.note }
    const d = getPath(defaults.data, path)
    return d === undefined ? null : { value: d, decision: null as number | null, note: "the code's default" }
  }

  const buildPatch = (): ConfigPatch => {
    let patch: Record<string, unknown> = {}
    for (const c of changes) patch = setPath(patch, c.path, c.to)
    if (!same(getPath(draft, 'symbols'), getPath(server, 'symbols')))
      patch.symbols = getPath(draft, 'symbols')
    return patch as ConfigPatch
  }
  const doSave = () => {
    update.mutate(buildPatch(), {
      onSuccess: () => {
        setDraft(null)
        setConfirm(false)
        toast.success('Settings saved', `${changes.length} change${changes.length === 1 ? '' : 's'} applied`)
      },
      onError: (e) => {
        setConfirm(false)
        toast.error('Save failed', e.message)
      },
    })
  }
  const save = () => {
    if (Object.keys(errors).length) return toast.error('Fix the fields marked first')
    if (highRisk.length) setConfirm(true)
    else doSave()
  }

  const field = (f: FieldDef) => {
    const v = getPath(form, f.path)
    const m = measuredFor(f.path)
    const changed = !same(getPath(server, f.path), v)
    const offMeasured = m !== null && !same(m.value, v)
    const err = errors[f.path]
    const inactive = f.path === 'paper.riskPerTradePct' && getPath(form, 'paper.sizingMode') !== 'risk'
    const diff = (
      <span className="field-diff small">
        {changed && <span className="warn">was {show(getPath(server, f.path))} · </span>}
        {m ? (
          offMeasured ? (
            <span className={m.decision ? 'warn' : 'muted'} title={m.note}>
              {m.decision ? 'research reference' : 'default'} {show(m.value)}
              {m.decision ? ` (decision ${m.decision})` : ''}
            </span>
          ) : (
            <span className="muted" title={m.note}>
              {m.decision ? 'matches research reference' : 'matches default'}
              {m.decision ? ` · decision ${m.decision}` : ''}
            </span>
          )
        ) : null}
      </span>
    )
    let control: ReactNode
    if (f.kind === 'bool')
      control = (
        <input type="checkbox" checked={Boolean(v)} onChange={(e) => edit(f.path, e.target.checked)} />
      )
    else if (f.kind === 'select')
      control = (
        <select
          className="input"
          value={String(v ?? f.options?.[0]?.[0] ?? '')}
          onChange={(e) => edit(f.path, e.target.value)}
        >
          {f.options?.map(([val, label]) => (
            <option key={val} value={val}>
              {label}
            </option>
          ))}
        </select>
      )
    else if (f.kind === 'tfs')
      control = (
        <ChipSelect
          options={[...DELTA_TIMEFRAMES]}
          value={(v as string[] | undefined) ?? []}
          onChange={(x) => edit(f.path, x)}
          emptyLabel="none"
        />
      )
    else
      control = (
        <input
          className="input mono"
          type="number"
          disabled={inactive}
          step={f.step ?? 'any'}
          value={typeof v === 'number' && Number.isFinite(v) ? String(v) : ''}
          onChange={(e) => edit(f.path, e.target.value === '' ? undefined : Number(e.target.value))}
        />
      )
    if (f.kind === 'bool')
      return (
        <label key={f.path} className={`check settings-row ${changed ? 'settings-changed' : ''}`}>
          {control}{' '}
          <span>
            {f.label}
            {f.hint && <span className="muted"> · {f.hint}</span>}
          </span>{' '}
          {diff}
        </label>
      )
    return (
      <label
        key={f.path}
        className={`field settings-row ${err ? 'field-error' : ''} ${changed ? 'settings-changed' : ''}`}
      >
        <span className="field-label">
          {f.label}
          {inactive && <span className="muted"> · inactive in this sizing mode</span>}
          {f.hint && <span className="muted"> · {f.hint}</span>}
        </span>
        {control}
        {err ? <span className="field-err">{err}</span> : diff}
      </label>
    )
  }

  const invalidSections = SECTIONS.filter(
    (sec) => sec.fields.some((f) => errors[f.path]) || (sec.key === 'data' && errors.symbols),
  )
  const editedKeys = new Set(changes.map((c) => c.section.key))
  const editedTitles = SECTIONS.filter((sec) => editedKeys.has(sec.key)).map((sec) => sec.title)
  const riskGroups = (['high', 'medium', 'low'] as Risk[]).map((risk) => ({
    risk,
    items: SECTIONS.filter((sec) => sec.risk === risk),
  }))
  const navLink = (id: string, label: string, extra?: ReactNode) => (
    <li key={id}>
      <a
        href={`#${id}`}
        className={`settings-nav-link ${activeId === id ? 'on' : ''}`}
        aria-current={activeId === id ? 'location' : undefined}
        onClick={(e) => {
          e.preventDefault()
          setActiveId(id)
        }}
      >
        <span className="settings-nav-label">{label}</span>
        {extra}
      </a>
    </li>
  )
  const editedMark = (
    <span className="settings-nav-edited" title="Has unsaved changes">
      <span aria-hidden>●</span>
      <span className="sr-only">has unsaved changes</span>
    </span>
  )
  const saveLabel = update.isPending ? 'Saving…' : highRisk.length ? 'Review and save' : 'Save settings'
  const saveDisabled = !canTrade || !dirty || update.isPending || Object.keys(errors).length > 0

  return (
    <div className="page settings-page">
      <PageHeader
        title="Settings"
        subtitle="Every setting the system runs on, grouped by what a change can cost. A change in a red group is read back to you before it is saved."
        meta={<Pill tone="muted">execution: {config.data?.execution?.mode ?? 'paper'}</Pill>}
        actions={
          <>
            {dirty && (
              <Pill tone="warn">
                {changes.length} unsaved change{changes.length === 1 ? '' : 's'}
              </Pill>
            )}
            <button className="btn" onClick={() => setDraft(null)} disabled={!dirty || update.isPending}>
              Revert
            </button>
            <button className="btn btn-cta" onClick={save} disabled={saveDisabled}>
              {saveLabel}
            </button>
          </>
        }
      />
      {!canTrade && (
        <Callout tone="info" title="Read-only access">
          Your role can look at settings but cannot change trading configuration.
        </Callout>
      )}

      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings sections">
          <label className="settings-section-picker">
            Settings section
            <select className="select" value={activeId} onChange={(e) => setActiveId(e.target.value)}>
              {riskGroups.map((g) => (
                <optgroup key={g.risk} label={RISK_LABEL[g.risk]}>
                  {g.items.map((sec) => (
                    <option key={sec.key} value={`settings-${sec.key}`}>
                      {sec.title}
                      {editedKeys.has(sec.key) ? ' · edited' : ''}
                    </option>
                  ))}
                </optgroup>
              ))}
              <optgroup label="Connection and audit">
                {isAdmin && <option value="delta-connection">Delta connection</option>}
                {isAdmin && <option value="telegram-connection">Telegram alerts</option>}
                <option value="fee-audit">Fee audit</option>
                <option value="scanner-overrides">Scanner overrides</option>
              </optgroup>
            </select>
          </label>
          {riskGroups.map((g) => (
            <div className="settings-nav-group" key={g.risk}>
              <h2 className="settings-nav-head">
                <span className={`settings-nav-dot risk-${g.risk}`} aria-hidden />
                {RISK_LABEL[g.risk]}
              </h2>
              <ul>
                {g.items.map((sec) =>
                  navLink(`settings-${sec.key}`, sec.title, editedKeys.has(sec.key) ? editedMark : undefined),
                )}
              </ul>
            </div>
          ))}
          <div className="settings-nav-group">
            <h2 className="settings-nav-head">
              <span className="settings-nav-dot risk-none" aria-hidden />
              Connection and audit
            </h2>
            <ul>
              {isAdmin && navLink('delta-connection', 'Delta connection')}
              {isAdmin && navLink('telegram-connection', 'Telegram alerts')}
              {navLink('fee-audit', 'Fee audit')}
              {navLink('scanner-overrides', 'Scanner overrides')}
            </ul>
          </div>
        </nav>

        <div className="settings-main">
          <fieldset
            className="settings-groups"
            disabled={!canTrade || update.isPending}
            aria-label="Trading settings"
          >
            {SECTIONS.filter((sec) => `settings-${sec.key}` === activeId).map((sec) => (
              <section
                key={sec.key}
                id={`settings-${sec.key}`}
                className={`settings-group risk-${sec.risk}`}
                aria-label={sec.title}
              >
                <Section
                  variant="panel"
                  title={
                    <span>
                      {sec.title} <Pill tone={RISK_TONE[sec.risk]}>{RISK_LABEL[sec.risk]}</Pill>
                    </span>
                  }
                  actions={editedKeys.has(sec.key) ? <Pill tone="warn">edited</Pill> : undefined}
                >
                  <p className="muted small settings-intro">{sec.intro}</p>
                  {sec.key === 'sizing' && (
                    <Callout
                      tone="info"
                      title={`Active mode: ${String(getPath(form, 'paper.sizingMode') ?? 'risk')}`}
                    >
                      {Number(getPath(form, 'paper.maxStopLossPct')) > 0 && stats.data
                        ? `Modeled stop-risk ceiling $${((stats.data.equity * Number(getPath(form, 'paper.maxStopLossPct'))) / 100).toFixed(2)} at current equity.`
                        : 'The stop-risk cap is unavailable or off.'}{' '}
                      The margin budget can be reduced by caps and contract rounding.
                    </Callout>
                  )}
                  <div className="form form-2 settings-fields">
                    {sec.fields
                      .filter(
                        (f) =>
                          !(
                            (f.path === 'paper.marginPerTrade' ||
                              f.path.startsWith('paper.marginLeverage.')) &&
                            getPath(form, 'paper.sizingMode') !== 'margin'
                          ) &&
                          !(
                            f.path === 'universe.top' && (getPath(form, 'universe.mode') ?? 'list') !== 'top'
                          ),
                      )
                      .map(field)}
                    {sec.key === 'data' && (
                      <div
                        className={`field ${errors.symbols ? 'field-error' : ''}`}
                        style={{ gridColumn: '1 / -1' }}
                      >
                        <span className="field-label">
                          Symbols
                          {(getPath(form, 'universe.mode') ?? 'list') !== 'list' && (
                            <span className="muted"> · used when the universe is a fixed list</span>
                          )}
                        </span>
                        <SymbolPicker
                          options={symbolOptions}
                          value={(getPath(form, 'symbols') as string[] | undefined) ?? []}
                          onChange={(v) => edit('symbols', v)}
                        />
                        {errors.symbols && <span className="field-err">{errors.symbols}</span>}
                        {config.data?.resolvedSymbols && (
                          <span className="muted small">
                            scanning {config.data.resolvedSymbols.length} symbols now
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </Section>
              </section>
            ))}
          </fieldset>

          {isAdmin && activeId === 'delta-connection' && <DeltaConnectionPanel />}
          {isAdmin && activeId === 'telegram-connection' && <TelegramConnectionPanel />}
          {activeId === 'fee-audit' && (
            <Disclosure
              id="fee-audit"
              title="Effective fees and scalper eligibility"
              hint="Read the active offer status and recent position fee breakdown"
            >
              <CostAudit />
            </Disclosure>
          )}
          {activeId === 'scanner-overrides' && (
            <section id="scanner-overrides" className="settings-group" aria-label="Per-scanner overrides">
              <Section
                variant="panel"
                title="Per-scanner overrides"
                actions={
                  <span className="muted small">edited on each scanner's page and on the Scanners page</span>
                }
              >
                <div className="muted small">
                  {Object.keys(config.data?.scanners ?? {}).length} scanner override(s) stored: reading, exit
                  mode, pairs, inputs. They layer over the groups above.
                </div>
              </Section>
            </section>
          )}
        </div>
      </div>

      {dirty && (
        <div className="settings-savebar" role="region" aria-label="Unsaved changes">
          <div className="settings-savebar-text">
            <b>
              {changes.length} unsaved change{changes.length === 1 ? '' : 's'}
            </b>
            <span className="muted small">
              {' '}
              in {editedTitles.join(', ') || 'symbols'}
              {highRisk.length ? ` · ${highRisk.length} in a group that can lose money` : ''}
            </span>
          </div>
          {invalidSections.length > 0 && (
            <button className="btn" onClick={() => setActiveId(`settings-${invalidSections[0].key}`)}>
              Fix {Object.keys(errors).length} invalid field{Object.keys(errors).length === 1 ? '' : 's'}
            </button>
          )}
          <div className="settings-savebar-actions">
            <button className="btn" onClick={() => setDraft(null)} disabled={update.isPending}>
              Revert
            </button>
            <button className="btn btn-cta" onClick={save} disabled={saveDisabled}>
              {saveLabel}
            </button>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirm}
        title={`Save ${changes.length} change${changes.length === 1 ? '' : 's'}, ${highRisk.length} of them in a section that can lose money?`}
        body={
          <div className="small">
            <table className="table small">
              <thead>
                <tr>
                  <th>setting</th>
                  <th>was</th>
                  <th>becomes</th>
                  <th>Reference</th>
                </tr>
              </thead>
              <tbody>
                {changes.map((c) => {
                  const m = measuredFor(c.path)
                  return (
                    <tr key={c.path} className={c.section.risk === 'high' ? 'loss' : ''}>
                      <td>
                        {c.field.label} <span className="muted">· {c.section.title}</span>
                      </td>
                      <td className="mono">{show(c.from)}</td>
                      <td className="mono">{show(c.to)}</td>
                      <td className="muted">
                        {m ? (
                          <>
                            {m.decision ? 'Research: ' : 'Default: '}
                            {show(m.value)}
                            {m.decision ? ` (decision ${m.decision})` : ''}
                            {m.decision && !same(m.value, c.to) ? ' — this overrides a measured value' : ''}
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            <p className="muted">
              Nothing here reaches an exchange: the account is paper. The decisions log is the place to record
              why, if the change stays.
            </p>
          </div>
        }
        confirmLabel="Save these changes"
        danger
        busy={update.isPending}
        onConfirm={doSave}
        onCancel={() => setConfirm(false)}
      />
    </div>
  )
}
