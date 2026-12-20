// Outbound-only bridge during a rolling ETH Paper deployment. Never opens the trading DB.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { TelegramStore } from '../telegram/store.ts';
import { telegramTransport, type Transport } from './alerts.ts';
import { atomicWrite, conditions, recent, type Snapshot } from '../isolation/ethAlertBridge.ts';

type History = {
  active: Record<string, number>;
  attempts: number[];
  lastSent?: { at: number; delivered: boolean };
};
export async function deliver(
  snapshot: Snapshot,
  history: History,
  send: Transport,
  now: number,
  save: () => void,
) {
  const { active, repeatMinutes, maxPerHour } = snapshot;
  if (
    !recent(snapshot.at, now) ||
    !Array.isArray(active) ||
    !active.every((k) => conditions.has(k)) ||
    !(repeatMinutes > 0) ||
    !(maxPerHour > 0)
  )
    return 'offline';
  history.attempts = history.attempts.filter((t) => now - t < 3600000);
  if (history.lastSent?.delivered === false && now - history.lastSent.at < 60000) return 'failed';
  for (const [key, label] of conditions) {
    const was = history.active[key],
      raised = active.includes(key);
    if (raised ? was && now - was < repeatMinutes * 60000 : !was) continue;
    if (history.attempts.length >= maxPerHour) return 'failed';
    history.attempts.push(now);
    history.lastSent = { at: now, delivered: false };
    save();
    try {
      await send(
        'ETH Paper · ' +
          (raised ? (was ? 'Still active' : 'Alert') : 'Resolved') +
          ' · ' +
          label +
          '. Check Operations for details.',
      );
    } catch {
      return 'failed';
    }
    history.lastSent.delivered = true;
    if (raised) history.active[key] = now;
    else delete history.active[key];
    save();
    // Revalidate both the source and the recipient before sending the next condition.
    break;
  }
  return 'ready';
}
async function run() {
  const [data, dir, state] = process.argv.slice(2);
  if (!data || !dir || !state) throw Error('Expected private data, runtime and state paths');
  const auth = new DatabaseSync(path.join(data, 'auth.db'), { readOnly: true });
  const store = new TelegramStore(data);
  const history: History = fs.existsSync(state)
    ? JSON.parse(fs.readFileSync(state, 'utf8'))
    : { active: {}, attempts: [] };
  for (;;) {
    let status = 'offline';
    try {
      const snapshot = JSON.parse(fs.readFileSync(path.join(dir, 'conditions.json'), 'utf8'));
      const c = store.read();
      if (
        c?.binding?.verifiedAt &&
        auth.prepare("SELECT 1 FROM users WHERE id=? AND role='admin' AND disabled=0").get(c.ownerId)
      ) {
        status = await deliver(
          snapshot,
          history,
          telegramTransport({ botToken: c.botToken, chatId: c.binding.chatId }),
          Date.now(),
          () => atomicWrite(state, history),
        );
      }
    } catch {
      /* Do not emit credential, network or provider details. */
    }
    try {
      atomicWrite(path.join(dir, 'delivery.json'), {
        state: status,
        at: Date.now(),
        lastSent: history.lastSent ?? null,
      });
    } catch {
      /* API restarting */
    }
    await wait(4000);
  }
}
if (import.meta.main) await run();
