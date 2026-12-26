import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RouteAdder } from '../api/extensions.ts';
import { TREND_SYMBOLS, type TrendView } from '../../../shared/trend.ts';

const refused = () => Object.assign(Error('Trend Paper service unavailable or stale'), { status: 503 });

/**
 * Read-only view of the Trend Paper desk, which runs as its own service and publishes one file.
 * The API never writes to that service and offers no control route for it.
 */
export function registerTrend(add: RouteAdder, allowed: () => unknown, dir = '/run/vnedge-trend-paper') {
  add('GET', '/api/paper/desks/trend', () => {
    allowed();
    let x: TrendView;
    try {
      const path = join(dir, 'view.json');
      const info = lstatSync(path);
      if (!info.isFile() || info.size > 900_000) throw refused();
      x = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      throw refused();
    }
    const now = Date.now();
    if (
      x?.version !== 1 ||
      x.desk !== 'trend' ||
      x.mode !== 'paper' ||
      !Number.isSafeInteger(x.at) ||
      x.at > now + 1000 ||
      // The service publishes every 5 s; a view older than 30 s means it has stopped.
      now - x.at > 30_000 ||
      !Number.isFinite(x.balance) ||
      !Array.isArray(x.rows) ||
      x.rows.length !== TREND_SYMBOLS.length ||
      !Array.isArray(x.positions) ||
      !Array.isArray(x.trades)
    )
      throw refused();
    return { ...x, servedAt: now };
  });
}
