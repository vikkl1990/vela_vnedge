import { lstatSync, readFileSync } from 'node:fs';
import type { AlertManager } from './alerts.ts';
import { conditions } from '../isolation/ethAlertBridge.ts';

// One operator-created, short-lived handover. No credentials, journal reads,
// transport changes, command polling, or synthetic native send records.
export function adoptRelayHistory(alerts: AlertManager, file: string, now = Date.now()) {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > 16384)
      return false;
    const { scope, at, active, attempts } = JSON.parse(readFileSync(file, 'utf8'));
    if (
      !Number.isSafeInteger(at) ||
      now < at ||
      now - at > 180000 ||
      !Array.isArray(attempts) ||
      !active ||
      typeof active !== 'object'
    )
      return false;
    const reminders = Object.entries(active).map(([key, t]) => {
      const label = conditions.get(key);
      if (!label || typeof t !== 'number' || t > at) throw Error('Invalid condition');
      return { key, at: t, label };
    });
    return alerts.adoptReminders(scope, attempts, reminders, now);
  } catch {
    return false;
  }
}
