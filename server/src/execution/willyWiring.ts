import type { App } from '../app.ts';
import { ETH_SCANNER_PAPER_FRAMES, TF_SECONDS } from '../config.ts';
import type { SignalRow } from '../db.ts';
import { logger } from '../log.ts';
import type { RunInfo } from '../scanners/engine.ts';
import { willyContract } from '../scanners/willyContracts.ts';
import { observedReaders } from './willyLevels.ts';
import { WillyWatch, liveStamp } from './willyWatch.ts';
import type { EthPrint } from '../../../shared/ethSetupWatch.ts';

const log = logger.scoped('eth-willy-watch');
export function startWillyWatch(app: App, paper: () => boolean) {
  if (!app.candles || !paper()) return;
  const engine = new WillyWatch((event, c, l) => {
    const record = {
      id: c.scannerId,
      tf: c.tf,
      close: c.closeAt,
      partial: c.partial,
      ...(l
        ? {
            label: l.label,
            source: l.source,
            level: l.price,
            from: l.from,
            first: l.cross,
            returned: l.returned,
          }
        : 'status' in c
          ? {
              status: c.status,
              decision: c.decisionId,
              long: c.long,
              reason: c.reason,
              crosses: c.levels.filter((x) => x.cross).length,
            }
          : {}),
    };
    setImmediate(() => log.info(event, record));
  });
  let config = app.config.get().scanners;
  let readers: string[] = [];
  const signals: SignalRow[] = [];
  function refresh() {
    const next = app.config.get().scanners;
    if (next === config && readers.length) return;
    config = next;
    engine.clear();
    signals.length = 0;
    const ids = Object.keys(config).filter(
      (id) => config[id].enabled && !config[id].hidden && !!willyContract(id),
    );
    readers = observedReaders(ids);
    log.info('catalogue', { readers: readers.length, enabled: ids.length, frames: ETH_SCANNER_PAPER_FRAMES });
  }
  function assigned(id: string, tf: string) {
    if (!config[id]?.enabled || config[id]?.hidden) return false;
    const loaded = app.registry.get(id);
    return !!loaded && app.scanners.isActive(loaded) && app.scanners.runsOn(id, 'ETHUSD', tf);
  }
  function seed(tf: string, at: number, partial: boolean) {
    if (
      !ETH_SCANNER_PAPER_FRAMES.includes(tf) ||
      engine.hasFrame(tf, at) ||
      app.candles.scanReadiness('ETHUSD', tf)
    )
      return;
    const bars = app.candles.get('ETHUSD', tf, { closedOnly: true, limit: 1000 });
    const cells = readers.map((id) => ({ id, assigned: assigned(id, tf), inputs: config[id]?.inputs }));
    if (engine.frame(tf, bars, cells, at, partial)) {
      log.info('frame', {
        tf,
        at,
        partial,
        assigned: cells.filter((c) => c.assigned).length,
        readers: cells.length,
      });
    }
  }
  const closed = (e: { symbol: string; tf: string; historical?: boolean }) => {
    if (e.symbol !== 'ETHUSD' || e.historical || !paper()) return;
    try {
      refresh();
      seed(e.tf, Date.now(), false);
    } catch {
      log.warn('Awaiting valid close for ' + e.tf);
    }
  };
  app.candles.on('closed', closed);
  return {
    signal(s: SignalRow) {
      if (s.symbol !== 'ETHUSD' || s.kind !== 'entry' || !willyContract(s.scannerId)) return;
      const i = signals.findIndex((old) => old.id === s.id);
      if (i >= 0) {
        signals[i] = s;
        return;
      }
      signals.push(s);
      if (signals.length > 256) signals.shift();
    },
    scan(id: string, run: RunInfo) {
      const now = Date.now();
      if (!willyContract(id) || !liveStamp(run, now) || !paper()) return;
      refresh();
      if (!assigned(id, run.tf)) return;
      seed(run.tf, now, true);
      const overlay = app.scanners.getOverlay(id, 'ETHUSD', run.tf);
      if (overlay?.at !== run.at) return;
      const plots = new Map<string, number>();
      for (const p of overlay.plots) {
        const b = p.data.at(-1);
        if (b && b.time === run.barTime && b.value !== null) {
          plots.set(p.title, b.value);
          if (p.key) plots.set(p.key, b.value);
        }
      }
      engine.scan(id, run, signals, plots, now);
    },
    trade(t: EthPrint) {
      engine.trade(t);
    },
    disconnect() {
      engine.disconnect();
    },
    snapshot(
      now: number,
      open: ReturnType<typeof app.paper.openPositions>,
      pending: ReturnType<typeof app.paper.pendingEntries>,
    ) {
      refresh();
      for (const f of app.candles.tracked()) {
        if (f.symbol !== 'ETHUSD' || !ETH_SCANNER_PAPER_FRAMES.includes(f.tf)) continue;
        const ms = TF_SECONDS[f.tf] * 1000;
        if (f.recovering || !f.loaded || f.dormant) engine.invalidate(f.tf);
        else if (f.lastClosedBarTime === Math.floor(now / ms) * ms - ms) seed(f.tf, now, true);
      }
      const state = engine.snapshot(now);
      return {
        ...state,
        cells: state.cells.map((c) => {
          if (!c.assigned) return c;
          if (!assigned(c.scannerId, c.tf))
            return { ...c, assigned: false, levels: [], unavailable: 'Reader inactive' };
          const same = (p: { symbol: string; scannerId: string; tf: string }) =>
            p.symbol === 'ETHUSD' && p.scannerId === c.scannerId && p.tf === c.tf;
          const p = open.find(same);
          return {
            ...c,
            book: p
              ? 'Open #' + p.id
              : pending.some(same)
                ? 'Pending'
                : app.risk.ethScannerEntriesPaused(c.scannerId, c.tf)
                  ? 'Entries paused'
                  : undefined,
          };
        }),
      };
    },
    stop() {
      app.candles.off('closed', closed);
    },
  };
}
