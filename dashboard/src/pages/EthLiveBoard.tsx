import { triggerDetail } from '../lib/ethTrigger'
import { Link } from 'react-router-dom'
import type { EthLiveBoard, EthLiveCell } from '../api/ethPaper'
import { useHealth } from '../api/queries'
import { ActionPill, Pill, SidePill, Time, TimeAgo } from '../components/kit'
import { fmtRecordedPrice } from '../lib/format'
import { tfMs } from '../lib/timeframes'
import { useLiveTick } from '../sse/prices'
import { useSSE } from '../sse/SSEProvider'

export function LiveStatus({ board }: { board?: EthLiveBoard }) {
  const { status } = useSSE()
  const tick = useLiveTick('ETHUSD')
  const health = useHealth()
  const streaming = status === 'connected' && health.isSuccess && health.data.feed.connected && !tick.stale
  const count = board?.rows.filter((r) => r.source === 'live').length
  return (
    <div className="cluster small" role="status">
      <Pill tone={streaming && board ? 'ok' : 'warn'}>
        {status !== 'connected'
          ? 'Stream disconnected'
          : !board
            ? 'Awaiting update'
            : streaming
              ? 'Live ETH'
              : 'Waiting for feed'}
      </Pill>
      {streaming && <b className="mono">${fmtRecordedPrice(tick.price)}</b>}
      {board && (
        <>
          <span>
            Last {board.tf} close <Time t={board.closeAt} />
          </span>
          <span>
            {count}/{board.rows.length} scanned at that close
          </span>
          <span className="muted">
            Next close <Time t={board.closeAt + tfMs(board.tf)} />
          </span>
        </>
      )}
    </div>
  )
}

const labels = {
  warm: 'Startup or manual scan',
  recovered: 'Recovered candle',
  superseded: 'Superseded candle',
  expired: 'Expired candle',
  overload: 'Queue overload',
  failed: 'Scan failed',
}

export function LiveCells({
  cell,
  assigned,
  tf,
  closeAt,
}: {
  cell?: EthLiveCell
  assigned: boolean
  tf: string
  closeAt?: number
}) {
  const fill = cell?.lastFill
  const decisions = cell?.decisions ?? []
  const context = cell?.contexts ?? []
  return (
    <>
      <td className="eth-cell-wrap" data-label="Scan">
        {!assigned ? (
          <span className="muted">Not assigned on {tf}</span>
        ) : !cell?.source ? (
          <span className="muted">{closeAt ? 'Awaiting scan' : 'Awaiting data'}</span>
        ) : cell.source === 'live' ? (
          <span className="eth-board-state">
            <Pill tone="ok">Scanned</Pill>
            <Time t={cell.completedAt} />
            {cell.completedAt && closeAt && (
              <span className="muted small">+{((cell.completedAt - closeAt) / 1000).toFixed(1)}s</span>
            )}
          </span>
        ) : (
          <span className="eth-board-state">
            <Pill tone="warn">{labels[cell.source]}</Pill>
            {cell.source !== 'failed' && <span className="muted small">Exits only</span>}
          </span>
        )}
      </td>
      <td className={decisions.length ? 'eth-cell-wrap' : 'eth-board-blank'} data-label="This close">
        {decisions.length ? (
          decisions.map((s) => (
            <div className="eth-board-signal" key={s.id}>
              <span>
                {s.kind === 'entry' ? 'Entry' : 'Exit'} <SidePill side={s.side} />
              </span>
              <span className="mono">{fmtRecordedPrice(s.price)}</span>
              <Time t={s.at} className="muted small" />
              {s.sl != null && <span className="muted small">SL {fmtRecordedPrice(s.sl)}</span>}
              {s.tp.length > 0 && (
                <span className="muted small">
                  TP{' '}
                  {s.tp
                    .slice(0, 3)
                    .map((p) => fmtRecordedPrice(p))
                    .join(' · ')}
                </span>
              )}
            </div>
          ))
        ) : (
          <span className="muted">
            {context.length
              ? 'Script notice'
              : cell?.source === 'live'
                ? (cell.quiet ?? 'No new signal')
                : '—'}
          </span>
        )}
      </td>
      <td
        className={decisions.length || context.length ? 'eth-cell-wrap' : 'eth-board-blank'}
        data-label="Paper decision"
      >
        {decisions.length
          ? decisions.map((s) => {
              const [action] = s.action.split(':')
              const reason = triggerDetail(s)
              return (
                <div className="eth-board-state" key={s.id}>
                  <ActionPill action={action} />
                  {reason && <span className="small">{reason}</span>}
                  {s.positionId && (
                    <Link
                      to={`/eth-scalping/journal?tf=${tf}&trade=${s.positionId}&status=all&scanner=${encodeURIComponent(cell!.scannerId)}`}
                    >
                      #{s.positionId}
                    </Link>
                  )}
                </div>
              )
            })
          : context.length
            ? null
            : '—'}
        {context.map((s) => (
          <div className="eth-board-state" key={s.id}>
            <span className="small">{triggerDetail(s)}</span>
          </div>
        ))}
      </td>
      <td className={fill ? 'eth-cell-wrap' : 'eth-board-blank'} data-label="Last fill · 24h">
        {fill ? (
          <span className="eth-board-state">
            <Link
              to={`/eth-scalping/journal?tf=${tf}&trade=${fill.positionId}&status=all&scanner=${encodeURIComponent(cell!.scannerId)}`}
            >
              #{fill.positionId} · {fill.reason}
            </Link>
            <b className="mono">{fmtRecordedPrice(fill.price)}</b>
            <span className="small muted">
              <Time t={fill.at} /> · <TimeAgo t={fill.at} />
            </span>
            <span className="small muted">
              {fill.fee == null ? 'Fee pending' : `Fee $${fill.fee.toFixed(4)}`}
            </span>
          </span>
        ) : (
          '—'
        )}
      </td>
    </>
  )
}
