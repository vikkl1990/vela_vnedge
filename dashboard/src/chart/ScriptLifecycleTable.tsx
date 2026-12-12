import { Link } from 'react-router-dom'
import type { JournalRow } from '../api/journal'
import type { ScriptLifecycle, ScriptSignal } from '../api/types'
import { DataTable } from '../components/DataTable'
import { fmtRecordedPrice } from '../lib/format'
import { tfMs } from '../lib/timeframes'
import {
  matchBotTrades,
  scriptOutcome,
  supersededTrades,
  unpairedBotNote,
  type LoadedBotTrades,
} from './scriptLifecycle'
import { newestScriptSignals, SCRIPT_SIGNALS_CAPTION, showsScriptSignals } from './scriptSignals'

/** One script's server-replayed lifecycle for one timeframe, with the bot trades it is read beside. */
export interface ScriptLifecycleView {
  /** The chart script this belongs to: a scanner id, or a cohort id in comparison mode. */
  id: string
  title: string
  tf: string
  loading: boolean
  error?: string
  data?: ScriptLifecycle
  /** Recorded bot trades for the same scanner, market and timeframe in the selected book. */
  rows: JournalRow[]
  /** The journal selection `rows` came from, so an unpaired script trade is not called untraded. */
  loaded: LoadedBotTrades
}

export const SCRIPT_LIFECYCLE_CAPTION =
  'Script-reported levels and outcomes replayed by the server on closed bars. Not bot fills, not a backtest.'
const SHOWN = 20
const utc = (at: number | null | undefined) =>
  at == null ? '—' : new Date(at).toISOString().replace('T', ' ').replace('.000Z', ' UTC')

export function ScriptLifecycleTable({ view }: { view: ScriptLifecycleView }) {
  const { data } = view
  const heading = `Script lifecycle · ${view.tf}`
  if (!data)
    return view.error ? (
      <p role="alert">
        {heading}: unavailable ({view.error}). No author fills are invented.
      </p>
    ) : (
      <p role="status">{heading}: loading the server replay…</p>
    )
  if (data.status !== 'ok')
    return (
      <p>
        {heading}:{' '}
        {(data.reason ?? 'no validated author lifecycle adapter for this script').replace(/[.\s]+$/, '')}; no
        author fills are invented.
      </p>
    )
  if (showsScriptSignals(data)) return <ScriptSignalsTable view={view} data={data} />
  const superseded = supersededTrades(data.trades)
  const matches = matchBotTrades(data.trades, view.rows, tfMs(view.tf))
    .sort((a, b) => b.trade.entryTime - a.trade.entryTime)
    .slice(0, SHOWN)
  return (
    <div className="script-lifecycle">
      <p>
        <strong>{heading}</strong>
      </p>
      <p className="small muted">{SCRIPT_LIFECYCLE_CAPTION}</p>
      <p className="small muted">
        {matches.length} of {data.trades.length} script trade{data.trades.length === 1 ? '' : 's'} shown,
        newest first · {data.bars} closed bars · {utc(data.from)} to {utc(data.through)}
        {data.sourceScannerId && data.sourceScannerId !== data.scannerId
          ? ` · read with ${data.sourceScannerId}`
          : ''}
      </p>
      <p className="small muted">
        Bot trades are paired from the loaded {view.loaded.book} journal only
        {view.loaded.from !== undefined ? `: closed trades that exited since ${utc(view.loaded.from)}` : ''}
        {view.loaded.complete ? '' : ', not fully loaded'}. The replay can reach further back.
      </p>
      <DataTable
        caption={`${heading} · ${view.title}`}
        rows={matches}
        rowKey={(m) => m.trade.id}
        pageSize={SHOWN}
        emptyLabel="The script reported no entries in the replayed bars."
        columns={[
          {
            key: 'entry',
            header: 'Script entry (UTC)',
            render: ({ trade }) => (
              <>
                {trade.side} · {utc(trade.entryTime)}
                <br />
                Entry {fmtRecordedPrice(trade.entryPrice)}
              </>
            ),
          },
          {
            key: 'levels',
            header: 'Script stop / TP1–TP3',
            render: ({ trade }) => (
              <>
                Stop {fmtRecordedPrice(trade.stop)}
                <br />
                {trade.targets.map((t) => fmtRecordedPrice(t)).join(' / ')}
              </>
            ),
            mobile: 'detail',
          },
          {
            key: 'outcome',
            header: 'Script outcome',
            render: ({ trade }) => (
              <>
                {scriptOutcome(trade, superseded.has(trade.id))}
                {trade.exit && (
                  <>
                    <br />
                    <span className="small">
                      {utc(trade.exit.time)}
                      {trade.exit.price != null ? ` · ${fmtRecordedPrice(trade.exit.price)}` : ''}
                    </span>
                  </>
                )}
              </>
            ),
          },
          {
            key: 'bot',
            header: 'Bot trade',
            render: ({ bot, trade }) =>
              bot ? (
                <>
                  <Link to={`/trades/${bot.id}/replay?book=${bot.book}`}>#{bot.id}</Link> · {bot.book}
                  <br />
                  Entry {fmtRecordedPrice(bot.entryPrice)} · stop {fmtRecordedPrice(bot.slOriginal ?? bot.sl)}
                  <br />
                  {bot.status === 'closed'
                    ? `${bot.exitReason ?? 'unknown'} · ${fmtRecordedPrice(bot.exitPrice)}`
                    : 'still open'}
                </>
              ) : (
                unpairedBotNote(trade, view.loaded)
              ),
          },
        ]}
      />
    </div>
  )
}

/** A configured reading has no folded lifecycle: the script's reported signals are listed as they were read. */
function ScriptSignalsTable({ view, data }: { view: ScriptLifecycleView; data: ScriptLifecycle }) {
  const heading = `Script signals · ${view.tf}`
  const signals = data.signals ?? []
  const shown = newestScriptSignals(signals, SHOWN)
  return (
    <div className="script-lifecycle script-signals">
      <p>
        <strong>{heading}</strong>
      </p>
      <p className="small muted">{SCRIPT_SIGNALS_CAPTION}</p>
      <p className="small muted">
        {shown.length} of {signals.length} script signal{signals.length === 1 ? '' : 's'} shown, newest first
        · {data.bars} closed bars · {utc(data.from)} to {utc(data.through)}
        {data.sourceScannerId && data.sourceScannerId !== data.scannerId
          ? ` · read with ${data.sourceScannerId}`
          : ''}
        . Script-reported, not bot fills.
      </p>
      <DataTable<ScriptSignal & { key: string }>
        caption={`${heading} · ${view.title}`}
        rows={shown.map((signal, i) => ({ ...signal, key: `${signal.time}:${signal.kind}:${i}` }))}
        rowKey={(signal) => signal.key}
        pageSize={SHOWN}
        emptyLabel="The script reported no signals in the replayed bars."
        columns={[
          {
            key: 'signal',
            header: 'Signal (UTC)',
            render: (signal) => (
              <>
                {[signal.side, signal.kind].filter(Boolean).join(' ')}
                {signal.kind === 'exit' && signal.exitType ? ` · ${signal.exitType}` : ''}
                <br />
                {utc(signal.time)}
              </>
            ),
          },
          {
            key: 'levels',
            header: 'Price / stop',
            render: (signal) => (
              <>
                {signal.price == null ? 'not reported' : fmtRecordedPrice(signal.price)}
                <br />
                Stop {signal.stop == null ? 'not reported' : fmtRecordedPrice(signal.stop)}
              </>
            ),
          },
          {
            key: 'targets',
            header: 'Targets',
            render: (signal) =>
              signal.targets.length ? signal.targets.map((t) => fmtRecordedPrice(t)).join(' / ') : '—',
            mobile: 'detail',
          },
          {
            key: 'label',
            header: 'Label / score',
            render: (signal) => (
              <>
                {signal.label || '—'}
                {signal.score != null && (
                  <>
                    <br />
                    <span className="small">Score {signal.score}</span>
                  </>
                )}
              </>
            ),
            mobile: 'detail',
          },
        ]}
      />
    </div>
  )
}
