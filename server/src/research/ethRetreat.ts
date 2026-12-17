import type { App } from '../app.ts';
import type { Position } from '../paper/logic.ts';
import { logger } from '../log.ts';

const log = logger.scoped('eth-retreat');
type Inputs = Pick<App, 'ethScalpingOnly' | 'config' | 'paper' | 'tradeMonitor' | 'depthRecorder'>;

// Use the existing ETH execution feed and the existing matched-control producer.
// No extra feed subscriptions, orders, shadow book, market queries or historical enrollment.
export function startEthRetreat(app: Inputs) {
  const enabled = () => {
    const c = app.config.get();
    return (
      app.ethScalpingOnly &&
      c.runtimeProfile === 'eth-scalping' &&
      c.execution.mode === 'paper' &&
      c.execution.allowProduction === false &&
      c.symbols.length === 1 &&
      c.symbols[0] === 'ETHUSD' &&
      app.paper.book === 0
    );
  };
  if (!enabled()) return;
  const { monitor, intrabarFlow } = app.tradeMonitor;
  const since = Date.now();
  const eligible = (p: Position) =>
    p.symbol === 'ETHUSD' &&
    !p.bt &&
    p.status === 'open' &&
    p.entryAt >= since &&
    !!p.policy?.paper.ethScannerPaper &&
    !p.executionPlan &&
    !p.basket;
  const input = (position: Position) => ({
    position,
    book: 0,
    scope: 'paper',
    ...app.paper.advisoryObservation(position),
  });
  const enrolled = new Map<number, number>();
  let reconcileAt = since + 30000;
  let sampleAt = since;
  let previous: { at: number; seq: number } | undefined;
  function opened(event: { type: string; position: Position }) {
    if (event.type !== 'opened') return;
    try {
      const p = event.position;
      if (!enabled() || !eligible(p)) return;
      monitor.enrollIntrabar(input(p), Date.now());
      enrolled.set(p.id, p.entryAt);
    } catch (error) {
      log.warn('ETH entry observation unavailable', String(error));
    }
  }
  function tick() {
    try {
      if (!enabled()) return;
      const now = Date.now();
      const due = monitor
        .due(now)
        .some(
          (t) => t.book === 0 && t.symbol === 'ETHUSD' && t.rule.startsWith('scanner-profit-retreat-guard'),
        );
      if (due || (enrolled.size && now >= sampleAt)) {
        // Reject a regressing feed. A re-read of the very same depth sequence
        // cannot count as a new confirmation in IntrabarProtectionStudy.
        let depth = app.depthRecorder.bookAt('ETHUSD', now, 1000);
        if (
          depth &&
          previous &&
          (depth.exchangeAt < previous.at || (depth.exchangeAt === previous.at && depth.seq < previous.seq))
        )
          depth = null;
        if (depth) previous = { at: depth.exchangeAt, seq: depth.seq };
        if (due) monitor.settle('ETHUSD', depth, now, (id) => app.paper.position(id), true);
        if (now >= sampleAt) {
          sampleAt = now + 1000;
          const flow = intrabarFlow.snapshot('ETHUSD', now);
          for (const [id, at] of enrolled) {
            const p = app.paper.position(id);
            if (!p || !eligible(p) || p.entryAt !== at) {
              enrolled.delete(id);
              continue;
            }
            monitor.observeIntrabar(input(p), flow, depth, now);
          }
        }
      }
      // Keep reconciliation out of shared close bursts and away from the
      // engine's tick and fill transactions. Never manufacture missed samples.
      if (now >= reconcileAt && now % 60000 >= 20000 && now % 60000 < 45000) {
        reconcileAt = now + 60000;
        monitor.resolve(now, true);
      }
    } catch (error) {
      log.warn('ETH depth observation unavailable', String(error));
    }
  }
  app.paper.on('position', opened);
  const timer = setInterval(tick, 250);
  timer.unref();
  return () => {
    clearInterval(timer);
    app.paper.off('position', opened);
    enrolled.clear();
  };
}
