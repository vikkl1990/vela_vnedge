/** One load per chart, bounded retry after failure, and explicit cleanup on unmount. */
export function pineStartup(
  load: () => Promise<void>,
  options: { active: () => boolean; failed: (error: unknown, final: boolean) => void; delays?: number[] },
) {
  let pending: Promise<void> | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let failures = 0
  const delays = options.delays ?? [2000, 5000, 15000]
  const run = (): Promise<void> => {
    if (stopped || !options.active()) return Promise.resolve()
    if (pending) return pending
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    pending = Promise.resolve()
      .then(load)
      .then(() => {
        failures = 0
      })
      .catch((error: unknown) => {
        pending = null
        if (stopped) return
        const delay = delays[failures++]
        options.failed(error, delay === undefined)
        if (delay === undefined) {
          failures = 0
          return
        }
        timer = setTimeout(() => {
          timer = undefined
          if (options.active()) void run()
        }, delay)
      })
    return pending
  }
  return {
    run,
    stop: () => {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = undefined
    },
  }
}
