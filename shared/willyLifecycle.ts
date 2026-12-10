/**
 * Folds a script's own ordered alert events into per-trade lifecycles for display.
 * Nothing is inferred from candles: a trade without a reported exit stays open.
 */
export type LifecycleEvent = {
  kind: "entry" | "exit" | "info" | string;
  side?: "long" | "short";
  exitType?: string;
  price?: number;
  sl?: number;
  tp?: number[];
  score?: number;
  barTime: number;
};
export type ScriptTrade = {
  id: string;
  side: "long" | "short";
  entryTime: number;
  entryPrice: number;
  stop: number;
  targets: [number, number, number];
  score: number | null;
  events: { type: string; time: number; price: number | null }[];
  exit: { type: string; time: number; price: number | null } | null;
};

const PROGRESS = new Set(["tp1", "tp2", "stop_update"]);
const TERMINAL = new Set(["tp3", "sl", "be", "flip", "close"]);
const num = (x: unknown): x is number =>
  typeof x === "number" && Number.isFinite(x);

type Exit = LifecycleEvent & { exitType: string };
const fits = (x: Exit, trade: ScriptTrade) =>
  x.side === undefined || x.side === trade.side;
const progressFirst = (exits: Exit[]) => [
  ...exits.filter((x) => PROGRESS.has(x.exitType)),
  ...exits.filter((x) => TERMINAL.has(x.exitType)),
];

/**
 * Events are folded bar by bar. The order of an exit and an entry inside one bar is not reliable (the
 * reader sorts exits first), so it is decided by what each event can belong to:
 * - a trade already open when the bar starts takes the bar's exits that fit it, targets and stop moves
 *   before its close, because a script settles its old trade before it reports a new one;
 * - then the bar's entries open;
 * - an exit that fitted no earlier trade (none was open, or it names the other side) belongs to the trade
 *   entered on this bar when their sides agree. After a trade closed on this bar, a further exit must
 *   name its side to be read that way; a side-less one is ambiguous and is dropped.
 */
export function foldScriptLifecycle(
  events: readonly LifecycleEvent[],
): ScriptTrade[] {
  const ordered = events
    .map((e, i) => ({ e, i }))
    .filter(
      ({ e }) =>
        e && num(e.barTime) && (e.kind === "entry" || e.kind === "exit"),
    )
    .sort((a, b) => a.e.barTime - b.e.barTime || a.i - b.i)
    .map(({ e }) => e);
  const trades: ScriptTrade[] = [];
  let open = null as ScriptTrade | null;
  const record = (x: Exit) => {
    const event = {
      type: x.exitType,
      time: x.barTime,
      price: num(x.price) ? x.price : null,
    };
    open!.events.push(event);
    if (TERMINAL.has(x.exitType)) {
      open!.exit = { ...event };
      open = null;
    }
  };
  for (let at = 0; at < ordered.length;) {
    const barTime = ordered[at].barTime;
    let end = at;
    while (end < ordered.length && ordered[end].barTime === barTime) end++;
    const bar = ordered.slice(at, end);
    at = end;
    const exits = bar.filter(
      (e): e is Exit =>
        e.kind === "exit" &&
        !!e.exitType &&
        (PROGRESS.has(e.exitType) || TERMINAL.has(e.exitType)),
    );
    const before = open;
    let later = exits;
    if (before) {
      later = exits.filter((x) => !fits(x, before));
      for (const x of progressFirst(exits.filter((x) => fits(x, before)))) {
        if (open === before) record(x);
        else if (x.side !== undefined) later.push(x);
      }
    }
    for (const e of bar) {
      const tp = e.tp;
      if (
        e.kind !== "entry" ||
        (e.side !== "long" && e.side !== "short") ||
        !num(e.price) ||
        !num(e.sl) ||
        !Array.isArray(tp) ||
        tp.length !== 3 ||
        !tp.every((x) => num(x))
      )
        continue;
      if (open?.side === e.side) continue;
      // An opposite entry without a reported close leaves the earlier trade open-ended.
      open = {
        id: `${e.barTime}:${e.side}`,
        side: e.side,
        entryTime: e.barTime,
        entryPrice: e.price,
        stop: e.sl,
        targets: [tp[0], tp[1], tp[2]],
        score: num(e.score) ? e.score : null,
        events: [],
        exit: null,
      };
      trades.push(open);
    }
    for (const x of progressFirst(later))
      if (open?.entryTime === barTime && fits(x, open)) record(x);
  }
  return trades;
}
