import type { AgentBoard, AgentDecision, AgentReading } from '../../../shared/ethAgents.ts';
import type { EthWatchSnapshot } from '../../../shared/ethSetupWatch.ts';
import type { DepthRecorder } from '../execution/depthRecorder.ts';
import type { IntrabarFlowSnapshot } from '../orderflow/intrabar.ts';
import { ETH_STRAT } from '../scanners/ethStrat.ts';
import { TF_SECONDS } from '../config.ts';
import type { Scan } from './ethAgentLedger.ts';
import type { Capture } from './ethProtection.ts';

type Depth = ReturnType<DepthRecorder['displayedLevels']>;
const price = (n: number) => String(Number(n.toFixed(4)));
const reading = (
  role: AgentReading['role'],
  call: string,
  detail: string,
  at: number,
  tone: AgentReading['tone'] = 'neutral',
): AgentReading => ({ role, call, detail, at, tone });
const signed = (n: number) => (n > 0 ? '+' : '') + n;

// A market observation is global ETH context. Never present these windows as
// historical conditions at the instant of a scanner's earlier decision.
export function marketRoles(
  at: number,
  book: Depth,
  previous: Depth,
  flow: IntrabarFlowSnapshot,
  largest: number,
): AgentReading[] {
  const { s5, s15, s60 } = flow.windows;
  const eligible = flow.covered && flow.at === at && flow.lastTradeAt !== null && flow.lastTradeAt <= at;
  const delta = s15.buy - s15.sell;
  const whale =
    eligible && s15.trades
      ? reading(
          'WHALE',
          delta > 0 ? 'Net buying' : delta < 0 ? 'Net selling' : 'Balanced flow',
          [s5, s15, s60].map((w, i) => [5, 15, 60][i] + 's ' + signed(w.buy - w.sell)).join(' · ') +
            ' contracts' +
            (largest ? ' · largest print in 60s ' + largest : ''),
          flow.lastTradeAt!,
          delta > 0 ? 'positive' : delta < 0 ? 'negative' : 'neutral',
        )
      : reading('WHALE', 'Flow unavailable', flow.reason ?? 'No covered prints in 15s', at, 'unknown');
  const valid = (d: Depth) =>
    d &&
    d.receivedAt <= at &&
    d.exchangeAt <= at &&
    at - Math.min(d.receivedAt, d.exchangeAt) <= 5000 &&
    d.bids.length &&
    d.asks.length &&
    d.bids[0].price < d.asks[0].price &&
    [...d.bids, ...d.asks].every(
      (l) => Number.isFinite(l.price) && l.price > 0 && Number.isFinite(l.size) && l.size > 0,
    );
  if (!book || !valid(book))
    return [
      whale,
      reading('RUG', 'Depth unavailable', 'No current two-sided book', at, 'unknown'),
      reading('SHILL', 'No comparison', 'Waiting for verified depth', at, 'unknown'),
    ];
  const sum = (arr: typeof book.bids) => arr.slice(0, 10).reduce((n, b) => n + b.size, 0);
  const bid = sum(book.bids),
    ask = sum(book.asks);
  const prior = previous && valid(previous) && previous.receivedAt < book.receivedAt ? previous : null;
  const drop = prior ? Math.max(1 - bid / sum(prior.bids), 1 - ask / sum(prior.asks)) : null;
  const rug = reading(
    'RUG',
    drop !== null && drop >= 0.5 ? 'Depth fell ≥50%' : drop === null ? 'Book observed' : 'Depth tracked',
    'Top 10 · ' + bid + ' bid / ' + ask + ' ask · spread $' + price(book.asks[0].price - book.bids[0].price),
    book.receivedAt,
    drop !== null && drop >= 0.5 ? 'negative' : 'neutral',
  );
  const agree = (bid - ask) * delta;
  const shill =
    eligible && s15.trades
      ? reading(
          'SHILL',
          agree > 0 ? 'Book and flow agree' : agree < 0 ? 'Book and flow diverge' : 'No directional edge',
          Math.round((100 * bid) / (bid + ask)) +
            '% displayed bids · ' +
            Math.round((100 * s15.buy) / (s15.buy + s15.sell)) +
            '% buys in 15s',
          book.receivedAt,
        )
      : reading('SHILL', 'No comparison', 'Waiting for covered 15s flow', at, 'unknown');
  return [whale, rug, shill];
}

export function scout(scan: Scan, s: EthWatchSnapshot) {
  const { scanner, tf } = scan;
  const w = scanner === ETH_STRAT ? s.frames.find((f) => f.tf === tf)?.watch : undefined;
  if (w && w.expires > s.at && w.armedAt <= s.at && w.tf === tf)
    return {
      crossed: !!w.first,
      armed: true,
      partial: w.partial,
      detail: (w.long ? 'Long' : 'Short') + ' trigger $' + price(w.trigger) + ' · stop $' + price(w.stop),
    };
  const end = Math.floor(s.at / (TF_SECONDS[tf] * 1000)) * TF_SECONDS[tf] * 1000 + TF_SECONDS[tf] * 1000;
  const c = s.willy?.cells.find(
    (v) => v.scannerId === scanner && v.tf === tf && v.assigned && v.closeAt === end,
  );
  const level = c?.levels.find((l) => l.cross && l.cross.receivedAt <= s.at);
  return {
    crossed: !!level,
    armed: false,
    partial: !c || c.partial,
    detail: level
      ? level.label + ' $' + price(level.price) + ' · ' + (level.cross!.up ? 'up' : 'down')
      : (c?.unavailable ?? (c ? c.levels.length + ' references' : 'No active reference')),
  };
}

export type Observed = Scan & { watch: ReturnType<typeof scout> };
export function agentRoles(
  at: number,
  watchAt: number,
  observed: Observed[],
  decisions: AgentDecision[],
  market: AgentReading[],
  protection: ReadonlyMap<number, Capture> = new Map(),
) {
  const rows = observed.filter((r) => r.live);
  const crossed = observed.filter((r) => r.watch.crossed);
  const armed = observed.filter((r) => r.watch.armed);
  const partial = observed.filter((r) => r.watch.partial).length;
  const entries = rows.reduce((n, r) => n + r.entries, 0),
    exits = rows.reduce((n, r) => n + r.exits, 0);
  const last = decisions[0];
  const active = decisions.filter((d) => d.stage === 'open' || d.stage === 'exiting');
  const exiting = active.filter((d) => d.stage === 'exiting').length;
  let latest: AgentBoard['latestFill'] = null;
  for (const d of decisions) {
    const f = d.fills.at(-1);
    if (
      f &&
      d.position &&
      (!latest || f.at > latest.fill.at || (f.at === latest.fill.at && f.id > latest.fill.id))
    )
      latest = { scanner: d.scanner, tf: d.tf, position: d.position, signal: d.id, fill: f };
  }
  const setup = reading(
    'SCOUT',
    crossed.length
      ? crossed.length + ' crossed'
      : armed.length
        ? 'Setup armed'
        : partial === observed.length
          ? 'Partial watch'
          : 'Watching',
    (observed.length === 1
      ? observed[0].watch.detail
      : armed.length + ' armed · ' + observed.length + ' assigned') +
      (partial ? ' · ' + partial + ' partial' : ''),
    watchAt,
    partial === observed.length ? 'unknown' : 'neutral',
  );
  const signal = reading(
    'SIGNAL',
    rows.length ? entries + ' entry / ' + exits + ' exit events' : 'Awaiting live close',
    rows.length === 1 && observed.length === 1 && !entries && !exits
      ? rows[0].note
      : rows.length + '/' + observed.length + ' scanners verified at this close',
    rows.length ? Math.max(...rows.map((r) => r.at)) : at,
    rows.length === observed.length ? 'neutral' : 'unknown',
  );
  const sniper = last
    ? reading(
        'SNIPER',
        last.side + ' · #' + last.id,
        'Signal ' +
          (last.price ? '$' + price(last.price) : 'price unknown') +
          ' · stop ' +
          (last.stop ? '$' + price(last.stop) : 'unavailable'),
        last.at,
      )
    : reading('SNIPER', 'No recent entry', 'Waiting for a native entry', at, 'unknown');
  const risk = last
    ? reading(
        'RISK',
        last.stage === 'blocked'
          ? 'Entry blocked'
          : last.stage === 'pending'
            ? 'Pending'
            : last.stage === 'cancelled'
              ? 'Cancelled'
              : last.stage === 'unverified'
                ? 'Unverified'
                : 'Entry accepted',
        last.action || 'No recorded disposition',
        last.at,
        last.stage === 'blocked' ? 'negative' : last.stage === 'unverified' ? 'unknown' : 'neutral',
      )
    : reading('RISK', 'No decision', 'No recent entry to evaluate', at, 'unknown');
  const chief = last
    ? reading(
        'CHIEF',
        last.stage === 'blocked'
          ? 'No entry'
          : last.stage === 'unverified'
            ? 'Evidence incomplete'
            : last.stage === 'pending'
              ? 'Awaiting fill'
              : last.stage === 'cancelled'
                ? 'Entry cancelled'
                : 'Position ' + last.stage,
        '#' +
          last.id +
          ' · ' +
          last.tf +
          ' ' +
          last.side +
          (last.position ? ' → #' + last.position : '') +
          (last.context ? ' · earlier 5m ' + last.context.side + ' #' + last.context.id : ''),
        last.fills.at(-1)?.at ?? last.at,
      )
    : reading('CHIEF', 'Observing', 'No linked signal', at);
  const checking = active.filter((d) => d.stage === 'open');
  const samples = checking.flatMap((d) => {
    const guard = d.position && protection.get(d.position);
    return guard ? [{ ...guard, id: d.position }] : [];
  });
  const tracked = samples.filter((s) => s.state !== 'unverified');
  const signals = tracked.filter((s) => s.state === 'triggered').length;
  const confirming = tracked.filter((s) => s.state === 'confirming').length;
  const single = checking.length === 1 ? samples[0] : undefined;
  const study = !checking.length
    ? ''
    : single
      ? ' · Retreat study #' + single.id + ' · ' + single.label
      : ' · Retreat study ' +
        tracked.length +
        '/' +
        checking.length +
        ' verified samples · ' +
        confirming +
        ' confirming · ' +
        signals +
        ' research triggers';
  const exit = reading(
    'EXIT',
    exiting ? exiting + ' exiting' : active.length ? active.length + ' open' : 'No verified open trade',
    active.length
      ? active.reduce((n, d) => n + (d.open ?? 0), 0) +
          ' contracts remaining · ' +
          exiting +
          ' exit intents' +
          study
      : 'No open quantity matched',
    single?.at ?? at,
  );
  const journal = latest
    ? reading(
        'JOURNAL',
        latest.fill.reason + ' · order #' + latest.fill.id,
        latest.fill.qty + ' at $' + price(latest.fill.price) + ' · ' + latest.fill.source,
        latest.fill.at,
      )
    : reading('JOURNAL', 'No matched fills', 'Waiting for execution evidence', at, 'unknown');
  return { roles: [setup, signal, ...market, sniper, risk, chief, exit, journal], latestFill: latest };
}
