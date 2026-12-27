import fs from 'node:fs';
import path from 'node:path';
import type { LiveSetup, SetupLedger } from '../../../shared/ethSetups.ts';

const STATUSES = new Set(['waiting', 'open', 'missed', 'won', 'lost', 'timed']);
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Decision 387: the lab watcher's ledger of live setups, as the dashboard reads it. The file is written
 * by another process; anything unreadable or misshapen is an empty ledger, never an error page.
 */
export function readSetupLedger(dataDir: string, keep = 300): SetupLedger {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'lab', 'setups.json'), 'utf8'));
    if (!raw || !Array.isArray(raw.setups) || !num(raw.goLive)) return { goLive: null, setups: [] };
    const setups = (raw.setups as LiveSetup[]).filter(
      (s) =>
        s &&
        typeof s.id === 'string' &&
        (s.side === 'long' || s.side === 'short') &&
        STATUSES.has(s.status) &&
        num(s.at) &&
        num(s.entry) &&
        num(s.stop) &&
        num(s.target),
    );
    return {
      goLive: raw.goLive,
      updatedAt: num(raw.updatedAt) ? raw.updatedAt : undefined,
      lastBar: num(raw.lastBar) ? raw.lastBar : undefined,
      priceError: typeof raw.priceError === 'string' ? raw.priceError : null,
      // Unfinished ones are always kept; the oldest finished ones give way first.
      setups:
        setups.length <= keep
          ? setups
          : [
              ...setups.filter((s) => s.status === 'waiting' || s.status === 'open'),
              ...setups.filter((s) => s.status !== 'waiting' && s.status !== 'open').slice(-keep),
            ].sort((a, b) => a.at - b.at),
    };
  } catch {
    return { goLive: null, setups: [] };
  }
}

/**
 * The folder the journal lives in. The isolated API points its own data folder at a temporary copy,
 * so the ledger is found beside the journal it actually opened, not under the process's data folder.
 */
export function journalDir(dbFile: string, fallback: string): string {
  return dbFile && dbFile !== ':memory:' ? path.dirname(dbFile) : fallback;
}
