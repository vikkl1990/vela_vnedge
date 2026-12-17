import type { Db } from '../db.ts';
import type { ScanEvent } from '../scanners/extractor.ts';
import { ETH_STRAT } from '../scanners/ethStrat.ts';

// Only a native, versioned trigger carries a setup identity. A trap or a
// numeric price repeated later cannot identify the same scanner decision.
export function ethSetupOrigin(scannerId: string, event: Pick<ScanEvent, 'barTime' | 'message' | 'side'>) {
  if (scannerId !== ETH_STRAT) return;
  try {
    const a = JSON.parse(event.message);
    if (
      a.ind === 'STRAT' &&
      a.v === '1.9.0' &&
      a.sym === 'ETHUSD' &&
      String(a.tf) === '1' &&
      a.action === (event.side === 'long' ? 'trigger_bull' : 'trigger_bear') &&
      Number.isSafeInteger(a.setupTime) &&
      a.setupTime > 0 &&
      a.setupTime % 60000 === 0 &&
      a.setupTime <= event.barTime
    )
      return a.setupTime as number;
  } catch {
    // Identity is optional. Leave ordinary stop and risk validation intact.
  }
}

// An already filled intent stays spent even across a fast stop, restart or
// a label change. The journal is the receipt. Failed attempts spend nothing.
export function spentEthEntry(
  db: Db,
  scanner: string,
  event: Pick<ScanEvent, 'barTime' | 'message' | 'side'>,
) {
  if (!event.side || !Number.isSafeInteger(event.barTime) || event.barTime <= 0) return;
  const origin = ethSetupOrigin(scanner, event);
  const matches = db.all<{ id: number; barTime: number; message: string }>(
    `SELECT p.id,s.bar_time barTime,s.message
       FROM signals s JOIN positions p ON p.id=s.position_id AND p.signal_id=s.id
      WHERE s.scanner_id=? AND s.symbol='ETHUSD' AND s.tf='1m'
        AND s.bar_time BETWEEN ? AND ? AND s.kind='entry' AND s.side=?
        AND p.scanner_id=s.scanner_id AND p.symbol=s.symbol AND p.tf=s.tf
        AND p.side=s.side AND p.bt=0 AND p.status IN ('open','closed')
        AND p.qty>0 AND p.entry_price>0`,
    scanner,
    origin ?? event.barTime,
    event.barTime,
    event.side,
  );
  for (const row of matches) {
    if (row.barTime === event.barTime)
      return '1m signal already filled on this candle (position ' + row.id + ')';
    if (origin !== undefined && ethSetupOrigin(scanner, { ...row, side: event.side }) === origin)
      return '1m STRAT setup already filled (position ' + row.id + ')';
  }
}
