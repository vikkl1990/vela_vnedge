import { useEffect, useState } from 'react'

/** A button that acts on its second press, and stands down by itself after four seconds. */
export function Twice({
  label,
  confirm,
  busy,
  onConfirm,
}: {
  label: string
  confirm: string
  busy?: boolean
  onConfirm: () => void
}) {
  const [armed, arm] = useState(false)
  useEffect(() => {
    if (!armed) return
    const t = setTimeout(() => arm(false), 4000)
    return () => clearTimeout(t)
  }, [armed])
  return (
    <button
      type="button"
      className={'btn btn-sm' + (armed ? ' ck-armed' : '')}
      disabled={busy}
      onClick={() => {
        if (!armed) return arm(true)
        arm(false)
        onConfirm()
      }}
    >
      {armed ? confirm : label}
    </button>
  )
}
