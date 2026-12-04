import type { IncubatorStore } from './store.ts';

/** Yield between complete cells; evidence, compatibility and the frozen clock stay unchanged. */
export async function restoreCooperatively(
  store: Pick<IncubatorStore, 'startRestorationSteps'>,
  at = Date.now(),
  isCurrent: () => boolean = () => true,
  yieldTurn: () => Promise<void> = () => new Promise((resolve) => setImmediate(resolve)),
): Promise<boolean> {
  const work = store.startRestorationSteps(at);
  try {
    for (;;) {
      if (!isCurrent()) return false;
      if (work.next().done) return true;
      await yieldTurn();
    }
  } finally {
    work.return(undefined);
  }
}
