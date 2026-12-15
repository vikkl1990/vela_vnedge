import type { RunFunnel } from '../scanners/engine.ts';

// Only describe the exact live close. Counts of raw labels and plots include
// history, so they must never be presented as new trade signals.
export function quietReason(funnel: RunFunnel | undefined) {
  if (funnel?.ethClose?.source !== 'live') return null;
  if (funnel.note?.trim()) return funnel.note.trim().slice(0, 160);
  const drops = Object.entries(funnel.drops ?? {}).filter(
    ([, count]) => Number.isSafeInteger(count) && count > 0,
  );
  if (drops.length)
    return drops
      .map(([reason, count]) => reason.replaceAll('_', ' ') + ' ×' + count)
      .join(' · ')
      .slice(0, 160);
  const events = funnel.events;
  if (!events) return null;
  if (events.entries > 0 || events.exits > 0) return 'No recorded decision';
  if (events.info > 0) return 'Context only';
  if (events.entries === 0 && events.exits === 0 && events.info === 0) return 'No setup';
  return null;
}
