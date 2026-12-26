import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../api/client'
import type { RiskState } from '../api/types'
import { useAuth } from '../auth/AuthGate'
import { fmtPct, fmtUsd } from '../lib/format'
import { ConfirmDialog, Pill, Time } from './kit'

/** The equity drawdown lock (decision 369): its limit, where it stands, and the operator unlock. */
export function DrawdownLock({ lock }: { lock: RiskState['drawdownLock'] }) {
  const auth = useAuth()
  const qc = useQueryClient()
  const [ask, setAsk] = useState(false)
  const unlock = useMutation({
    mutationFn: api.riskDrawdownUnlock,
    retry: false,
    onSettled: () => qc.invalidateQueries({ queryKey: ['risk'] }),
  })
  if (!lock) return <>Off</>
  if (!lock.locked)
    return (
      <>
        Locks at {fmtPct(lock.limitPct, 0)} below {fmtUsd(lock.peak)} · now {fmtPct(lock.drawdownPct, 1)}{' '}
        below
      </>
    )
  return (
    <span className="cluster">
      <Pill tone="danger">Locked</Pill>
      <span>
        Equity fell {fmtPct(lock.locked.drawdownPct, 1)} from {fmtUsd(lock.peak)} at{' '}
        <Time t={lock.locked.at} />. No new entries; open trades still exit.
      </span>
      {auth.canTrade && (
        <button className="btn btn-sm" type="button" disabled={unlock.isPending} onClick={() => setAsk(true)}>
          Unlock entries
        </button>
      )}
      {unlock.isError && (
        <small role="alert">Could not confirm the unlock. Check the lock before retrying.</small>
      )}
      <ConfirmDialog
        open={ask}
        title="Unlock ETH entries?"
        confirmLabel="Unlock"
        onCancel={() => setAsk(false)}
        onConfirm={() => {
          unlock.mutate()
          setAsk(false)
        }}
        body={`Entries resume and the lock measures ${fmtPct(lock.limitPct, 0)} from today's equity. The loss that tripped it is not counted again.`}
      />
    </span>
  )
}
