import { startWillyWatch } from './willyWiring.ts';
import type { App } from '../app.ts';
import type { SignalRow } from '../db.ts';
import type { WsTrade } from '../delta/ws.ts';
import type { RunInfo } from '../scanners/engine.ts';
import { sourceHash } from '../paper/fingerprint.ts';
import { chartReadingHash } from '../scanners/chartReceipts.ts';
import { ETH_STRAT } from '../scanners/ethStrat.ts';
import { ETH_SCANNER_PAPER_FRAMES } from '../config.ts';
import { logger } from '../log.ts';
import { EthSetupWatch } from './ethSetupWatch.ts';

const log = logger.scoped('eth-watch');

// Reattach only levels from the current live candle and the same program and inputs.
// The downtime is never replayed as a crossing.
function restore(app: App, monitor: EthSetupWatch, tf: string, hash: string | null, reading: string) {
  const r = app.db.get<RunInfo & { stamp: string; receipt: string }>(
    `SELECT s.symbol,s.tf,s.at,s.bar_time barTime,s.funnel stamp,c.payload receipt
     FROM scanner_runs s JOIN chart_signal_receipts c USING(scanner_id,symbol,tf)
     WHERE s.scanner_id=? AND s.symbol='ETHUSD' AND s.tf=? AND s.error IS NULL AND s.funnel IS NOT NULL`,
    ETH_STRAT,
    tf,
  );
  if (!r || !hash) return;
  const receipt = JSON.parse(r.receipt);
  r.funnel = JSON.parse(r.stamp);
  const stamp = r.funnel?.ethClose;
  if (
    stamp?.source !== 'live' ||
    receipt?.scannerId !== ETH_STRAT ||
    receipt.symbol !== 'ETHUSD' ||
    receipt.tf !== tf ||
    receipt.sourceHash !== hash ||
    receipt.readingHash !== reading ||
    receipt.barTime !== r.barTime ||
    !(receipt.at >= r.at && receipt.at <= stamp.completedAt)
  )
    return;
  const rows = app.db.all<SignalRow>(
    `SELECT id,at,bar_time barTime,scanner_id scannerId,symbol,tf,kind,message,side,action
     FROM signals WHERE scanner_id=? AND symbol='ETHUSD' AND tf=? AND bar_time=? AND at BETWEEN ? AND ?
     ORDER BY id DESC LIMIT 32`,
    ETH_STRAT,
    tf,
    r.barTime,
    r.at,
    stamp.completedAt,
  );
  monitor.scan(r, rows, Date.now(), true);
}

/** Wired on the execution process only, after the books' own trade listeners. */
export function startEthSetupWatch(app: App) {
  const paper = () => {
    const cfg = app.config.get();
    return (
      app.ethScalpingOnly &&
      cfg.runtimeProfile === 'eth-scalping' &&
      cfg.execution.mode === 'paper' &&
      cfg.execution.allowProduction === false &&
      app.paper.book === 0 &&
      cfg.symbols.length === 1 &&
      cfg.symbols[0] === 'ETHUSD'
    );
  };
  if (!paper()) return;
  const monitor = new EthSetupWatch((event, w) => {
    // No I/O in the feed listener. At most one record per setup transition.
    const record = { ...w };
    setImmediate(() => log.info(event, record));
  });
  const willy = startWillyWatch(app, paper);
  const recent: SignalRow[] = [];
  let config = app.config.get().scanners[ETH_STRAT];
  let source = app.registry.get(ETH_STRAT)?.patched;
  let reading = chartReadingHash(ETH_STRAT, config);
  const active = (tf: string) => {
    const loaded = app.registry.get(ETH_STRAT);
    return loaded && app.scanners.isActive(loaded) && app.scanners.runsOn(ETH_STRAT, 'ETHUSD', tf);
  };
  const refresh = () => {
    const next = app.config.get().scanners[ETH_STRAT],
      program = app.registry.get(ETH_STRAT)?.patched;
    if (config === next && program === source) return;
    const newReading = chartReadingHash(ETH_STRAT, next);
    if (newReading !== reading || program !== source) {
      recent.length = 0;
      for (const tf of ETH_SCANNER_PAPER_FRAMES) monitor.invalidate(tf);
    }
    config = next;
    source = program;
    reading = newReading;
  };
  const hash = source ? sourceHash(source) : null;
  for (const tf of ETH_SCANNER_PAPER_FRAMES) {
    try {
      if (active(tf)) restore(app, monitor, tf, hash, reading);
    } catch {
      log.warn('Awaiting live setup on ' + tf);
    }
  }
  const initial = monitor.snapshot();
  log.info('watching', { frames: initial.frames.map((f) => [f.tf, f.status, f.watch?.signalId]) });
  const signal = (s: SignalRow) => {
    willy?.signal(s);
    if (s.symbol !== 'ETHUSD' || s.scannerId !== ETH_STRAT) return;
    recent.push(s);
    if (recent.length > 64) recent.shift();
  };
  const scan = ({ id, lastRun }: { id: string; lastRun?: RunInfo }) => {
    if (!lastRun) return;
    try {
      willy?.scan(id, lastRun);
    } catch {
      log.warn('Willy observation skipped');
    }
    if (id !== ETH_STRAT) return;
    try {
      refresh();
      if (paper() && active(lastRun.tf)) monitor.scan(lastRun, recent);
      else monitor.invalidate(lastRun.tf);
    } catch {
      log.warn('Setup observation skipped');
    }
  };
  const status = ({ connected }: { connected: boolean }) => {
    monitor.connection(connected);
    if (!connected) willy?.disconnect();
  };
  const trade = (t: WsTrade) => {
    if (t.symbol !== 'ETHUSD') return;
    try {
      if (paper()) {
        const accepted = monitor.trade(t);
        if (accepted) willy?.trade(accepted);
      }
    } catch {
      monitor.connection(false);
      willy?.disconnect();
    }
  };
  monitor.connection(app.feed.connected);
  app.feed.on('trade', trade);
  app.feed.on('status', status);
  app.scanners.on('signal', signal);
  app.scanners.on('scanner', scan);
  app.ethSetupSnapshot = () => {
    try {
      if (!paper()) return;
      refresh();
      const open = app.paper.openPositions(),
        pending = app.paper.pendingEntries();
      const state = monitor.snapshot();
      for (const frame of state.frames) {
        const match = (p: { scannerId: string; symbol: string; tf: string }) =>
          p.scannerId === ETH_STRAT && p.symbol === 'ETHUSD' && p.tf === frame.tf;
        if (!active(frame.tf)) {
          monitor.invalidate(frame.tf);
          frame.status = 'unavailable';
          frame.watch = undefined;
        }
        const position = open.find(match);
        frame.book = position
          ? 'Open #' + position.id
          : pending.some(match)
            ? 'Entry pending'
            : app.risk.ethScannerEntriesPaused(ETH_STRAT, frame.tf)
              ? 'Entries paused'
              : null;
      }
      try {
        state.willy = willy?.snapshot(state.at, open, pending);
      } catch {
        log.warn('Willy snapshot unavailable');
      }
      return state;
    } catch {
      return;
    }
  };
  return () => {
    app.feed.off('trade', trade);
    app.feed.off('status', status);
    app.scanners.off('signal', signal);
    app.scanners.off('scanner', scan);
    willy?.stop();
    app.ethSetupSnapshot = undefined;
  };
}
