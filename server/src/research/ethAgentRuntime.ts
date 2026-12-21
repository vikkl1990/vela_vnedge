import type { App } from '../app.ts';
import type { Db } from '../db.ts';
import type { EntryContext } from '../paper/engine.ts';
import type { WsTrade } from '../delta/ws.ts';
import { IntrabarFlow } from '../orderflow/intrabar.ts';
import { IndicatorTape, type Observation } from './ethIndicators.ts';
import { capitalReceipt } from './ethCapital.ts';
import { closeJournal } from './ethCloseJournal.ts';
import { compareHistory, loadMemory, loadWarmup } from './ethIndicatorHistory.ts';
import { logger } from '../log.ts';
import {
  AGENT_VERSION,
  confirmed,
  evaluate,
  frameAt,
  decisionFrame,
  insideStop,
  released,
  voteFor,
  type Evaluation,
  type MarketFrame,
  type Subject,
  type Vote,
} from './ethAgentPolicy.ts';

const log = logger.scoped('eth-agent-review');
type Inputs = Pick<App, 'ethScalpingOnly' | 'paper' | 'config' | 'feed' | 'depthRecorder' | 'db' | 'candles'>;
export function initCalls(db: Db) {
  db.db.exec(`CREATE TABLE IF NOT EXISTS eth_agent_calls(
   signal_id INTEGER NOT NULL,leg TEXT NOT NULL,version TEXT NOT NULL,scanner TEXT NOT NULL,
   tf TEXT NOT NULL,side TEXT NOT NULL,policy TEXT NOT NULL,source TEXT NOT NULL,
   at INTEGER NOT NULL,recorded INTEGER NOT NULL,bar_close INTEGER NOT NULL,
   position_id INTEGER,entry_at INTEGER,eligible INTEGER NOT NULL,snapshot TEXT NOT NULL,
   PRIMARY KEY(signal_id,leg,version));
   CREATE INDEX IF NOT EXISTS eth_agent_recent ON eth_agent_calls(leg,recorded);`);
}

export function startAgentReview(app: Inputs, dataDir?: string) {
  const { paper, db } = app;
  const enabled = () => {
    const c = app.config.get();
    return (
      app.ethScalpingOnly &&
      !db.readOnly &&
      paper.book === 0 &&
      c.runtimeProfile === 'eth-scalping' &&
      c.execution.mode === 'paper' &&
      c.execution.allowProduction === false &&
      c.symbols.length === 1 &&
      c.symbols[0] === 'ETHUSD'
    );
  };
  if (!enabled()) return;
  initCalls(db);
  const active = (id: string, tf: string) => {
    const s = app.config.get().scanners[id];
    return (
      s?.enabled &&
      !s.hidden &&
      !id.includes('machine-learning-rsi') &&
      s.pairs?.some((p) => p.symbol === 'ETHUSD' && p.tf === tf)
    );
  };
  const flow = new IntrabarFlow();
  const since = Date.now();
  const memory = loadMemory(dataDir, since);
  const tape = new IndicatorTape();
  const journal = closeJournal(dataDir, since, loadWarmup(dataDir, since), (e) =>
    log.warn('ETH closed bar checkpoint skipped', String(e)),
  );
  for (const o of journal.initial) tape.push(o);
  const onClose = (o: Observation) => {
    if (o.symbol !== 'ETHUSD' || o.receivedAt > Date.now()) return;
    try {
      if (
        tape.push(o, () =>
          app.candles.get('ETHUSD', o.tf, { closedOnly: true, to: o.bar.time - 1, limit: 39 }),
        )
      )
        journal.append(o);
    } catch (error) {
      log.warn('ETH indicator sample skipped', String(error));
    }
  };
  let lastReceipt = 0;
  flow.observeSymbols(['ETHUSD'], since);
  flow.connection(!!app.feed.connected, since);
  let current: MarketFrame | undefined;
  let epoch = since;
  const previous = new Map<number, Evaluation>();
  const watched = new Map<number, Subject | null>();
  function reset(at: number) {
    flow.connection(false, at);
    epoch = at;
    current = undefined;
    previous.clear();
  }
  const detach = app.depthRecorder.addCapture((symbol, kind, value, at) => {
    if (symbol !== 'ETHUSD') return;
    if (kind === 'gap') {
      reset(at);
      return;
    }
    if (kind === 'trade' && app.feed.connected) {
      flow.connection(true, at);
      lastReceipt = Math.max(lastReceipt, at);
      flow.onTrade(value as WsTrade, at);
    }
  });
  const status = ({ connected }: { connected: boolean }) => {
    if (!connected) reset(Date.now());
  };
  app.feed.on('status', status);
  // Read only calls committed before this decision, never scanner acceptance,
  // later price, final disposition or a post-restart historical alert.
  const peers = (at: number) =>
    db
      .all<Vote>(
        `SELECT signal_id id,scanner,tf,side,recorded at,bar_close AS "close" FROM eth_agent_calls
     WHERE leg='entry' AND recorded>=? AND recorded<? AND version=? ORDER BY recorded,signal_id`,
        Math.max(epoch, at - 90000),
        at,
        AGENT_VERSION,
      )
      .filter((v) => active(v.scanner, v.tf));
  const record = (
    id: number,
    s: Subject,
    close: number,
    review: Evaluation,
    position?: { id: number; entryAt: number },
    first?: Evaluation,
  ) => {
    const leg = position ? 'exit' : 'entry';
    let capital;
    if (!position) {
      try {
        const c = app.config.get().ethScannerPaper;
        if (c?.independentSides)
          capital = capitalReceipt(paper, { scannerId: s.scanner, tf: s.tf, side: s.side }, c.minMarginUsd);
      } catch (e) {
        log.warn('ETH allocation snapshot skipped', String(e));
      }
    }
    db.run(
      `INSERT INTO eth_agent_calls(signal_id,leg,version,scanner,tf,side,policy,source,at,recorded,bar_close,position_id,entry_at,eligible,snapshot)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      leg,
      AGENT_VERSION,
      s.scanner,
      s.tf,
      s.side,
      s.policy,
      s.source,
      review.at,
      Date.now(),
      close,
      position?.id ?? null,
      position?.entryAt ?? null,
      Number(released(s, leg)),
      JSON.stringify({ review, first, capital }),
    );
  };
  function entry(c: EntryContext, side: Subject['side']) {
    if (
      !enabled() ||
      !app.feed.connected ||
      !c.signalId ||
      c.at < epoch ||
      !active(c.scannerId, c.tf) ||
      c.symbol !== 'ETHUSD' ||
      !c.policy?.sourceHash ||
      c.policy.paper.ethScannerPaper?.executionModel !== 'coordinated-depth-v1'
    )
      return;
    const signal = db.signalById(c.signalId);
    if (
      !signal ||
      signal.at < epoch ||
      signal.scannerId !== c.scannerId ||
      signal.tf !== c.tf ||
      signal.side !== side ||
      signal.barTime !== c.signalBar?.time
    )
      return;
    const vote = voteFor(signal, c.at);
    if (!vote) return;
    const s = { scanner: vote.scanner, tf: vote.tf, side, policy: c.policy.id, source: c.policy.sourceHash };
    // A print received after the decision clock must not contribute to this entry.
    const frame =
      lastReceipt < c.at
        ? decisionFrame(c.at, current, flow.snapshot('ETHUSD', c.at), () =>
            app.depthRecorder.bookAt('ETHUSD', c.at, 1000, 10),
          )
        : undefined;
    const indicators = compareHistory(tape.setup(s.tf, side, c.at), side, c.at, memory);
    const review = evaluate(s, peers(c.at), c.at, frame, 0, { indicators });
    record(c.signalId, s, vote.close, review);
    return review;
  }
  app.candles?.on('closed', onClose);
  paper.agentEntry = entry;
  function tick() {
    const now = Date.now();
    if (!enabled() || !app.feed.connected) {
      reset(now);
      return;
    }
    flow.connection(true, now);
    flow.pulse(now);
    const book = app.depthRecorder.bookAt('ETHUSD', now, 1000, 10);
    const frame = frameAt(now, book, flow.snapshot('ETHUSD', now), current);
    if (!frame) {
      previous.clear();
      return;
    }
    current = frame;
    const open = paper
      .openPositions()
      .filter((p) => p.entryAt >= since && p.symbol === 'ETHUSD' && p.status === 'open' && !p.bt);
    for (const id of watched.keys())
      if (!open.some((p) => p.id === id)) {
        watched.delete(id);
        previous.delete(id);
      }
    if (!open.length) return;
    let recent: Vote[] | undefined;
    for (const p of open) {
      if (
        !p.signalId ||
        p.executionPlan ||
        p.basket ||
        p.policy?.adoptedAt ||
        !p.policy?.sourceHash ||
        p.qtyOpen !== p.qty ||
        !active(p.scannerId, p.tf) ||
        p.fills.some((f) => f.reason !== 'entry' && f.reason !== 'funding')
      ) {
        previous.delete(p.id);
        continue;
      }
      if (!watched.has(p.id)) {
        const seen = db.get<Subject>(
          `SELECT scanner,tf,side,policy,source FROM eth_agent_calls
          WHERE signal_id=? AND leg='entry' AND version=? AND recorded<=? AND recorded>=?`,
          p.signalId,
          AGENT_VERSION,
          p.entryAt,
          since,
        );
        watched.set(p.id, seen ?? null);
      }
      const s = watched.get(p.id);
      if (
        !s ||
        s.policy !== p.policy.id ||
        s.source !== p.policy.sourceHash ||
        s.scanner !== p.scannerId ||
        s.tf !== p.tf ||
        s.side !== p.side
      )
        continue;
      recent ??= peers(now);
      const review = evaluate(s, recent, now, frame, p.entryAt, {
        entryPrice: p.entryPrice,
        minute: tape.frame('1m', now),
      });
      const first = previous.get(p.id);
      if (!first || !confirmed(first, review)) {
        if (review.exit) previous.set(p.id, review);
        else previous.delete(p.id);
        continue;
      }
      previous.delete(p.id);
      if (!insideStop(p.side, p.sl, frame)) continue;
      watched.set(p.id, null);
      if (
        paper.pendingExits().some((i) => i.position_id === p.id) ||
        paper.pendingEntries().some((x) => x.id === p.id)
      )
        continue;
      const valid = db.get(
        `SELECT 1 FROM positions p WHERE p.id=? AND p.signal_id=? AND p.bt=0 AND p.symbol='ETHUSD'
        AND p.entry_at=? AND p.policy_id=? AND p.status='open' AND p.qty_open=p.qty AND p.policy_adopted_at IS NULL
        AND EXISTS(SELECT 1 FROM entry_fill_evidence e WHERE e.book=0 AND e.position_id=p.id AND e.qty=p.qty AND e.at=p.entry_at AND e.price=p.entry_price AND e.source='depth')
        AND NOT EXISTS(SELECT 1 FROM evidence_flags f WHERE f.position_id=p.id AND f.entry_at=p.entry_at AND f.status='quarantined')
        AND NOT EXISTS(SELECT 1 FROM execution_accounting a WHERE a.position_id=p.id AND a.state!='complete')`,
        p.id,
        p.signalId,
        p.entryAt,
        s.policy,
      );
      if (!valid) continue;
      record(p.signalId, s, 0, review, p, first);
      if (released(s, 'exit')) paper.considerAgentExit(p, first, review);
    }
  }
  let timer: ReturnType<typeof setTimeout>;
  function schedule() {
    timer = setTimeout(
      () => {
        try {
          tick();
        } catch (error) {
          reset(Date.now());
          log.warn('ETH agent sample skipped', String(error));
        }
        schedule();
      },
      1000 - (Date.now() % 1000),
    );
    timer.unref();
  }
  schedule();
  return () => {
    clearTimeout(timer);
    detach();
    app.feed.off('status', status);
    app.candles?.off('closed', onClose);
    if (paper.agentEntry === entry) paper.agentEntry = undefined;
  };
}
