import type { AgentBoard, AgentReading } from '../../../shared/ethAgents.ts';
import type { App } from '../app.ts';
import type { EngineClient } from './client.ts';
import type { EngineFrame } from './protocol.ts';
import type { RouteAdder } from '../api/extensions.ts';
import { ETH_SCANNER_PAPER_FRAMES, type AppConfig } from '../config.ts';
import { assignedReaders } from '../api/ethFrameTiming.ts';
import { willyContract } from '../scanners/willyContracts.ts';
import { IntrabarFlow } from '../orderflow/intrabar.ts';
import { readAgentLedger } from './ethAgentLedger.ts';
import { openProtection } from './ethProtection.ts';
import { attachCalls, loadAgentStudies } from './ethAgentJournal.ts';
import { agentRoles, marketRoles, scout } from './ethAgentRoles.ts';

const eth = 'ETHUSD';
const allowed = (cfg: AppConfig) =>
  cfg.runtimeProfile === 'eth-scalping' &&
  cfg.execution.mode === 'paper' &&
  cfg.execution.allowProduction === false;
const refusal = (status: number, message: string) => Object.assign(Error(message), { status });

// Lives only in the isolated reporting service. No reference to a writer,
// order dispatcher, signed API, strategy parameters or controller.
type Inputs = Pick<App, 'db' | 'ethSetupSnapshot' | 'depthRecorder' | 'config' | 'ethScalpingOnly'>;
export class EthAgents {
  private app: Inputs;
  private studies: ReturnType<typeof loadAgentStudies>;
  private flow = new IntrabarFlow();
  private previous: ReturnType<App['depthRecorder']['displayedLevels']> = null;
  private boards = new Map<string, AgentBoard>();
  private started = Date.now();
  private configured?: AppConfig;
  private printPeaks = new Map<number, number>();
  private cells: { scanner: string; tf: string }[] = [];
  constructor(app: Inputs, dataDir?: string) {
    this.app = app;
    this.studies = dataDir ? loadAgentStudies(dataDir) : new Map();
    this.flow.observeSymbols([eth]);
  }
  reset() {
    this.flow.connection(false);
    this.printPeaks.clear();
    this.previous = null;
    this.boards.clear();
  }
  frame(f: EngineFrame) {
    if (f.kind === 'invalidate' || (f.kind === 'state' && !f.data.feed?.connected)) this.reset();
    if (f.kind !== 'depth' || f.data.feed !== 'execution' || f.data.symbol !== eth) return;
    const { kind, payload, at } = f.data;
    if (kind === 'gap') this.reset();
    if (kind === 'trade' && payload?.symbol === eth) {
      if (!Number.isSafeInteger(at) || at > Date.now() || Date.now() - at > 3000) {
        this.reset();
        return;
      }
      this.flow.onTrade(payload, at);
      if (
        Number.isSafeInteger(payload.timeMs) &&
        payload.timeMs <= at &&
        at - payload.timeMs <= 2000 &&
        payload.timeKnown !== false &&
        payload.aggressor &&
        Number.isFinite(payload.qty) &&
        payload.qty > 0
      ) {
        const second = Math.floor(payload.timeMs / 1000) * 1000;
        this.printPeaks.set(second, Math.max(this.printPeaks.get(second) ?? 0, payload.qty));
      }
    }
  }
  sample(now = Date.now()) {
    const app = this.app;
    const cfg = app.config.get();
    if (!app.db.readOnly || !app.ethScalpingOnly || !allowed(cfg)) {
      this.reset();
      return;
    }
    const s = app.ethSetupSnapshot?.();
    if (!s?.connected || !Number.isSafeInteger(s.at) || s.at > now || now - s.at > 5000) {
      this.reset();
      return;
    }
    if (cfg !== this.configured) {
      this.cells = ETH_SCANNER_PAPER_FRAMES.flatMap((tf) =>
        assignedReaders(cfg, tf).map((scanner) => ({ tf, scanner })),
      );
    }
    this.flow.connection(true, now);
    this.flow.pulse(now);
    const book = app.depthRecorder.displayedLevels(eth, now);
    for (const key of this.printPeaks.keys()) if (key < now - 60000 || key > now) this.printPeaks.delete(key);
    const market = marketRoles(
      now,
      book,
      this.previous,
      this.flow.snapshot(eth, now),
      Math.max(0, ...this.printPeaks.values()),
    );
    this.previous = book;
    const { decisions, scans, protection } = app.db.transaction(() => {
      const ledger = readAgentLedger(app.db, this.cells, now);
      attachCalls(app.db, ledger.decisions, now);
      return { ...ledger, protection: openProtection(app.db, ledger.decisions, now) };
    });
    const observed = scans.map((scan) => ({ ...scan, watch: scout(scan, s) }));
    const tickAt =
      s.tick &&
      s.tick.exchangeAt <= s.tick.receivedAt &&
      s.tick.receivedAt <= s.at &&
      now - s.tick.exchangeAt <= 10000
        ? s.tick.exchangeAt
        : null;
    const frames = ETH_SCANNER_PAPER_FRAMES.map((tf) => {
      const rows = observed.filter((r) => r.tf === tf);
      return {
        tf,
        assigned: rows.length,
        live: rows.filter((r) => r.live).length,
        crossed: rows.filter((r) => r.watch.crossed).length,
      };
    });
    const next = new Map<string, AgentBoard>();
    for (const { tf } of frames) {
      const frame = observed.filter((r) => r.tf === tf);
      const scanners = frame.map((r) => ({
        id: r.scanner,
        name: willyContract(r.scanner)?.name ?? r.scanner,
        live: r.live,
        crossed: r.watch.crossed,
      }));
      const events = decisions.filter((d) => d.tf === tf);
      for (const scanner of [null, ...scanners.map((v) => v.id)]) {
        const key = tf + '/' + (scanner ?? '');
        const subset = scanner ? events.filter((d) => d.scanner === scanner) : events;
        const { roles, latestFill } = agentRoles(
          now,
          s.at,
          scanner ? frame.filter((r) => r.scanner === scanner) : frame,
          subset,
          market,
          protection,
        );
        const prior = this.boards.get(key);
        const changed: AgentReading[] = prior
          ? roles
              .filter(
                (role, i) =>
                  role.call !== prior.roles[i].call ||
                  (role.role === 'RISK' && role.detail !== prior.roles[i].detail),
              )
              .map((r) => ({ ...r, at: now }))
          : [];
        const changes = changed.length
          ? [...changed, ...(prior?.changes ?? [])].slice(0, 30)
          : (prior?.changes ?? []);
        const recent = subset.filter((d) => d.at >= now - 86400000).slice(0, 24);
        for (const d of subset)
          if (
            (d.id === latestFill?.signal ||
              d.stage === 'open' ||
              d.stage === 'exiting' ||
              d.stage === 'pending') &&
            !recent.includes(d)
          )
            recent.push(d);
        next.set(key, {
          study: this.studies.get(key),
          tf,
          scanner,
          frames,
          scanners,
          decisions: recent,
          roles,
          changes,
          latestFill,
          at: now,
          started: this.started,
          symbol: eth,
          mode: 'paper',
          tickAt,
        });
      }
    }
    // Swap only complete observations. Preserve history for surviving
    // assignments across product refreshes. Removed cells disappear here.
    this.boards = next;
    this.configured = cfg;
  }
  // A compact health record for the operator, with no raw prints or signal payloads.
  status() {
    const boards = ETH_SCANNER_PAPER_FRAMES.flatMap((tf) => this.boards.get(tf + '/') ?? []);
    if (!boards.length) return;
    const b = boards[0];
    return {
      at: b.at,
      roles: b.roles.length,
      frames: b.frames.map((f) => f.tf + ' ' + f.live + '/' + f.assigned),
      crossed: b.frames.reduce((n, f) => n + f.crossed, 0),
      market: b.roles.slice(2, 5).map((r) => r.call),
      lastOrder: Math.max(0, ...boards.map((v) => v.latestFill?.fill.id ?? 0)),
      lastSignal: Math.max(0, ...boards.map((v) => v.decisions[0]?.id ?? 0)),
    };
  }
  get(tf: string, scanner: string, now = Date.now()) {
    if (!this.app.ethScalpingOnly || !this.app.db.readOnly || !allowed(this.app.config.get()))
      throw refusal(409, 'Isolated ETH Paper required');
    if (!ETH_SCANNER_PAPER_FRAMES.includes(tf)) throw refusal(400, 'Select an ETH timeframe');
    // A GET can be the first read after the mirror refreshes its config
    // (including product-only revisions). Rebuild once for all readers
    // instead of exposing the prior assignments or waiting for the timer.
    if (this.configured !== this.app.config.get()) this.sample(now);
    const board = this.boards.get(tf + '/' + scanner);
    if (!board && this.boards.size) throw refusal(400, 'Scanner is not assigned on this timeframe');
    if (!board || board.at > now || now - board.at > 5000 || this.configured !== this.app.config.get())
      throw refusal(503, 'Waiting for current ETH agent observations');
    return { ...board, servedAt: now };
  }
}

export function attachEthAgents(app: App, client: EngineClient, dataDir?: string) {
  if (!app.ethScalpingOnly || !app.db.readOnly || !allowed(app.config.get())) return;
  const desk = new EthAgents(app, dataDir);
  const original = client.onFrame;
  client.onFrame = (frame) => {
    original(frame);
    try {
      desk.frame(frame);
    } catch {
      desk.reset();
    }
  };
  let lastWarning = 0,
    lastReport = 0,
    lastOrder = 0;
  const timer = setInterval(() => {
    try {
      if (!client.fresh) desk.reset();
      else {
        desk.sample();
        const status = desk.status();
        if (status && (status.at - lastReport >= 60000 || status.lastOrder > lastOrder)) {
          console.info('ETH agents', JSON.stringify(status));
          lastOrder = status.lastOrder;
          lastReport = status.at;
        }
      }
    } catch {
      desk.reset();
      if (Date.now() - lastWarning > 60000) {
        console.warn('ETH agents waiting for a consistent Paper snapshot');
        lastWarning = Date.now();
      }
    }
  }, 1500);
  timer.unref();
  return {
    register(add: RouteAdder) {
      add('GET', '/api/paper/eth/agents', (_params, url) => {
        const q = url.searchParams;
        if ([...q.keys()].some((k) => !['tf', 'scanner'].includes(k) || q.getAll(k).length !== 1))
          throw refusal(400, 'Use one ETH timeframe and an optional scanner');
        return desk.get(q.get('tf') ?? '', q.get('scanner') ?? '');
      });
    },
    close() {
      clearInterval(timer);
      client.onFrame = original;
      desk.reset();
    },
  };
}
