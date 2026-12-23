import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../api/client'
import { useAuth } from '../auth/AuthGate'
import { ConfirmDialog } from './kit'

type Target = 'ETH' | 'Meme' | 'Solana'
type Action = 'pause' | 'resume' | 'close'
export default function DeskControl({
  desk,
  paused,
  entrySlot,
  limited = false,
}: {
  desk: Target
  paused: boolean
  entrySlot?: number
  limited?: boolean
}) {
  const auth = useAuth()
  const qc = useQueryClient()
  const [ask, set] = useState<{ action: Action; id?: string } | null>(null)
  const mutation = useMutation({
    mutationFn: async ({ action, id }: { action: Action; id?: string }) => {
      if (desk === 'Solana') await api.solanaControl(action, id)
      else if (desk === 'Meme') await api.memeControl(action, id)
      else if (action === 'pause') await api.riskKill('paused by ' + auth.user.username, false)
      else if (action === 'resume') await api.riskResume(true)
      else throw Error('Invalid control')
    },
    retry: false,
    onSettled: () =>
      qc.invalidateQueries({
        queryKey: desk === 'ETH' ? ['risk'] : desk === 'Meme' ? ['meme-paper'] : ['paper-desks', 'solana'],
      }),
  })
  if (!auth.canTrade) return null
  const action = paused ? 'resume' : 'pause'
  const title = (a: Action) =>
    a === 'close' ? 'Close Solana position' : (a === 'pause' ? 'Pause ' : 'Resume ') + desk + ' entries'
  const valid =
    ask?.action === 'close' ? !!entrySlot && String(entrySlot) === ask.id : ask?.action === action && !limited
  return (
    <>
      <button className="btn btn-sm" disabled={limited || mutation.isPending} onClick={() => set({ action })}>
        {limited ? 'Loss limit active' : title(action)}
      </button>
      {entrySlot && (
        <button
          className="btn btn-sm"
          disabled={mutation.isPending}
          onClick={() => set({ action: 'close', id: String(entrySlot) })}
        >
          {title('close')}
        </button>
      )}
      {mutation.isError && (
        <small role="alert">Could not confirm the action. Check {desk} Paper before retrying.</small>
      )}
      <ConfirmDialog
        open={!!ask && valid}
        title={ask ? title(ask.action) + '?' : ''}
        confirmLabel="Confirm"
        onCancel={() => set(null)}
        onConfirm={() => {
          if (ask && valid) mutation.mutate(ask)
          set(null)
        }}
        body={
          ask?.action === 'close'
            ? 'Request a Paper exit for entry slot ' +
              entrySlot +
              '. The fill requires a later executable pool observation.'
            : desk +
              ' Paper only. ' +
              (paused
                ? 'Existing risk limits still apply.'
                : 'Existing stops and exits stay active.' +
                  (desk === 'Solana' ? ' Any unfilled buy will be cancelled.' : ''))
        }
      />
    </>
  )
}
