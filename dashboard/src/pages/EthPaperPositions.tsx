import { useQueryClient } from '@tanstack/react-query'
import { willyContract } from '../../../shared/willyContracts'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { useClosePosition, usePositions } from '../api/queries'
import type { Position } from '../api/types'
import { useCanTrade } from '../auth/AuthGate'
import {
  Callout,
  ConfirmDialog,
  EmptyState,
  Pill,
  Pnl,
  QueryState,
  Section,
  SidePill,
  Time,
} from '../components/kit'
import { fmtMoney, fmtRecordedPrice } from '../lib/format'
import { ethLink } from '../lib/ethWorkspace'
import { useNow } from '../lib/useNow'

function ScalperWindow({ until }: { until: number }) {
  const now = useNow(1000)
  const seconds = Math.ceil((until - now) / 1000)
  return (
    <div className="cluster small">
      <Pill tone={seconds > 0 ? 'accent' : 'muted'}>
        {seconds > 0
          ? `Scalper window · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} left`
          : 'Scalper window ended'}
      </Pill>
      {seconds > 0 && (
        <span className="muted">
          Eligible exit fills through <Time t={until} /> · liquidations excluded
        </span>
      )}
    </div>
  )
}

export function EthPaperPositions({ tf, scanner }: { tf: string; scanner?: string }) {
  const positions = usePositions()
  const close = useClosePosition()
  const canTrade = useCanTrade()
  const queryClient = useQueryClient()
  const [selected, setSelected] = useState<Position | null>(null)
  const [requested, setRequested] = useState<number | null>(null)
  return (
    <Section variant="panel" title="Open positions" hint={`ETHUSD · ${tf}`} className="eth-position-panel">
      {close.isError && <Callout tone="danger">{close.error.message}</Callout>}
      {requested !== null && (
        <p className="muted small" role="status">
          Exit requested for #{requested}. The journal updates as executable depth confirms fills.
        </p>
      )}
      <QueryState {...positions} data={positions.data} onRetry={() => positions.refetch()}>
        {(all) => {
          const rows = all.filter(
            (p) => p.symbol === 'ETHUSD' && p.tf === tf && (!scanner || scanner === p.scannerId),
          )
          if (!rows.length) return <EmptyState title={`No open Paper positions on ${tf}.`} />
          return (
            <ul className="eth-position-list">
              {rows.map((p) => {
                const journal = `/eth-scalping/journal?tf=${tf}&trade=${p.id}&status=open&scanner=${encodeURIComponent(p.scannerId)}`
                const exit = p.execution?.pending
                const leverage = p.marginLeverage ?? p.leverage
                return (
                  <li key={p.id} className="eth-position">
                    <div className="eth-position-head">
                      <div className="stack">
                        <Link to={journal} title={p.scannerId}>
                          {willyContract(p.scannerId)?.name ?? p.scannerName}
                        </Link>
                        <div className="cluster">
                          <SidePill side={p.side} />
                          {p.scannerId && scanner !== p.scannerId && (
                            <Link to={ethLink('overview', tf, p.scannerId)}>Focus on desk</Link>
                          )}
                          <Link to={ethLink('chart', tf, p.scannerId)}>Chart ↗</Link>
                          <span className="muted small">
                            #{p.id} · <Time t={p.entryAt} mode="datetime" />
                          </span>
                          {exit && <Pill tone="warn">Exit pending · {exit.reason}</Pill>}
                        </div>
                      </div>
                      <div className="eth-position-mark">
                        <span className="muted small">Unrealized</span>
                        <Pnl value={p.unrealizedPnl} />
                      </div>
                    </div>
                    <dl className="eth-position-facts">
                      <div>
                        <dt>Entry fill</dt>
                        <dd>{fmtRecordedPrice(p.entryPrice)}</dd>
                      </div>
                      <div>
                        <dt>Stop</dt>
                        <dd>{fmtRecordedPrice(p.sl)}</dd>
                      </div>
                      <div>
                        <dt>Open qty</dt>
                        <dd>{fmtRecordedPrice(p.qtyOpen)}</dd>
                      </div>
                      <div>
                        <dt>Margin in use</dt>
                        <dd>{p.margin == null ? '–' : '$' + fmtMoney(p.margin)}</dd>
                      </div>
                      <div>
                        <dt>Leverage</dt>
                        <dd>{leverage == null ? '–' : `${leverage}×`}</dd>
                      </div>
                      <div>
                        <dt>Fees paid</dt>
                        <dd>${fmtMoney(p.fees, 4)}</dd>
                      </div>
                      <div>
                        <dt>Net at mark after paid fees</dt>
                        <dd>
                          <Pnl value={p.realizedPnl + p.unrealizedPnl - p.fees} decimals={4} />
                        </dd>
                      </div>
                    </dl>
                    {p.scalperUntil != null && <ScalperWindow until={p.scalperUntil} />}
                    <div className="cluster">
                      <Link className="btn btn-sm" to={journal}>
                        Fill details
                      </Link>
                      {canTrade && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={close.isPending || !!exit || requested === p.id}
                          onClick={() => {
                            close.reset()
                            setSelected(p)
                          }}
                        >
                          Request exit
                        </button>
                      )}
                    </div>
                  </li>
                )
              })}
            </ul>
          )
        }}
      </QueryState>
      <ConfirmDialog
        open={selected !== null}
        title="Request a Paper exit?"
        body={
          selected && (
            <>
              Close the remaining {fmtRecordedPrice(selected.qtyOpen)} contracts on{' '}
              {willyContract(selected.scannerId)?.name ?? selected.scannerName} #{selected.id}. The position
              stays open until observed depth confirms the exit.
            </>
          )
        }
        confirmLabel="Request exit"
        busy={close.isPending}
        onCancel={() => setSelected(null)}
        onConfirm={() => {
          if (!selected) return
          close.mutate(selected.id, {
            onSuccess: () => {
              setRequested(selected.id)
              void queryClient.invalidateQueries({ queryKey: ['eth-scalping', 'journal'] })
              void queryClient.invalidateQueries({ queryKey: ['journal'] })
              void queryClient.invalidateQueries({ queryKey: ['journal-detail', 'paper', selected.id] })
            },
            onSettled: () => setSelected(null),
          })
        }}
      />
    </Section>
  )
}
