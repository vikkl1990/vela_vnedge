import type { PaperEngine } from '../paper/engine.ts';
import type { Db } from '../db.ts';
import { TF_SECONDS } from '../config.ts';
import type { Position } from '../paper/logic.ts';

export const ETH_STRAT = 'strat-trap-vwap-engine-author-native';
const PREFIX = 'eth-strat.entry-bar.';

// 0 leaves author history intact. The engine supplies 1 (flat), 2 (pending),
// 3/4 (held), or 5 (ambiguous). A chart or a backtest never reads the book.
/**
 * The highest and lowest price traded from a STRAT position's fill to the end of its entry bar.
 *
 * The script tests the whole entry candle for a stop or target touch, as if the trade had been open
 * since the bar began. Paper fills seconds into that bar, so the candle's high or low can predate
 * the fill (position 50836: a print above the stop 16 s before the entry closed the trade). The
 * script is given these post-fill extremes for that one candle instead. When they were not observed
 * from the fill onwards (a restart inside the bar), the script skips the entry candle; Paper's own
 * stop and targets act on live prints throughout either way.
 */
export class StratEntryBars {
  private readonly startedAt: number;
  /** Positions being watched or already read; an entry leaves when its position closes. */
  private readonly live = new Map<number, { high: number; low: number; end: number; frozen: boolean }>();
  private db: Db;
  constructor(db: Db, startedAt: number) {
    this.db = db;
    this.startedAt = startedAt;
    // Ranges kept for positions that closed while the engine was down.
    if (!db.readOnly)
      db.run?.(
        `DELETE FROM kv WHERE k LIKE '${PREFIX}%' AND CAST(substr(k, ${PREFIX.length + 1}) AS INTEGER) NOT IN (SELECT id FROM positions WHERE status='open')`,
      );
  }
  private key(id: number) {
    return PREFIX + id;
  }
  /** One executable print. `open` is the book's open positions. */
  observe(open: readonly Position[], symbol: string, price: number, time: number) {
    if (symbol !== 'ETHUSD') return;
    const held = new Set<number>();
    for (const p of open) {
      if (p.scannerId !== ETH_STRAT || p.symbol !== symbol) continue;
      held.add(p.id);
      // Only a position opened while this process was watching has an unbroken record.
      if (p.entryAt < this.startedAt || time < p.entryAt) continue;
      let r = this.live.get(p.id);
      if (!r) {
        const span = TF_SECONDS[p.tf] * 1000;
        const end = (Math.floor(p.entryAt / span) + 1) * span;
        this.live.set(p.id, (r = { high: p.entryPrice, low: p.entryPrice, end, frozen: false }));
      }
      if (r.frozen || time >= r.end) continue;
      if (price > r.high) r.high = price;
      if (price < r.low) r.low = price;
    }
    // A closed position needs its range no longer, in memory or on disk.
    for (const [id, r] of this.live)
      if (!held.has(id)) {
        this.live.delete(id);
        if (r.frozen) this.db.run?.('DELETE FROM kv WHERE k=?', this.key(id));
      }
  }
  /** The post-fill extremes once the entry bar has closed; undefined when they were not fully observed. */
  range(p: Pick<Position, 'id' | 'entryAt' | 'entryPrice' | 'tf'>, lastClosedBar: number) {
    const span = TF_SECONDS[p.tf] * 1000;
    const start = Math.floor(p.entryAt / span) * span;
    if (lastClosedBar < start) return undefined;
    const seen = this.live.get(p.id);
    if (seen?.frozen) return { high: seen.high, low: seen.low };
    const saved = this.db.kvGet<{ high: number; low: number }>(this.key(p.id));
    if (saved && saved.high >= saved.low && saved.low > 0) {
      // Read after a restart: remember it so the position's close can clear it.
      this.live.set(p.id, { ...saved, end: start + span, frozen: true });
      return saved;
    }
    if (p.entryAt < this.startedAt) return undefined;
    // A bar with no print after the fill still has the fill itself as its only observation.
    const r = seen ?? { high: p.entryPrice, low: p.entryPrice, end: start + span, frozen: false };
    r.frozen = true;
    this.live.set(p.id, r);
    const frozen = { high: r.high, low: r.low };
    // Later runs, and a restart, must read the same candle the first run read.
    this.db.kvSet(this.key(p.id), frozen);
    return frozen;
  }
  /** How many positions are tracked; for tests and diagnostics. */
  get tracked() {
    return this.live.size;
  }
}

export function stratSnapshot(book: PaperEngine, db: Db, tf: string, last: number, bars?: StratEntryBars) {
  const match = (p: { scannerId: string; symbol: string; tf: string }) =>
    p.scannerId === ETH_STRAT && p.symbol === 'ETHUSD' && p.tf === tf;
  const open = book.openPositions().filter(match);
  const pending = book.pendingEntries().filter(match);
  const p = open[0];
  const key = [...open.map((x) => 'o' + x.id), ...pending.map((x) => 'p' + x.id)].join(',');
  const state = (vnPaperState: number, more: Record<string, number> = {}) => ({
    key,
    positionId: p?.id ?? null,
    inputs: {
      vnPaperState,
      vnPaperStart: 0,
      vnPaperEntry: 0,
      vnPaperSL: 0,
      vnPaperT1: 0,
      vnPaperT2: 0,
      vnPaperT3: 0,
      vnPaperHi: 0,
      vnPaperLo: 0,
      ...more,
    },
  });
  if (book.book !== 0 || open.length > 1) return state(5);
  if (!p) return state(pending.length ? 2 : 1);
  // Restore the original, unrounded author plan only for a real filled position.
  // The actual fill, protection, quantities and fees remain owned by Paper.
  const row = db.get<{ bar_time: number; message: string }>(
    "SELECT bar_time,message FROM signals WHERE id=? AND position_id=? AND scanner_id=? AND symbol='ETHUSD' AND tf=? AND kind='entry' AND side=?",
    p.signalId,
    p.id,
    ETH_STRAT,
    tf,
    p.side,
  );
  if (!row) return state(5);
  try {
    const a = JSON.parse(row.message);
    const span = TF_SECONDS[tf] * 1000;
    const start = Math.floor(p.entryAt / span) * span;
    const long = p.side === 'long';
    const levels = [a.sl, a.entry, a.tp1, a.tp2, a.tp3];
    if (
      !Number.isSafeInteger(start) ||
      start > last ||
      row.bar_time + span > start ||
      a.ind !== 'STRAT' ||
      a.v !== '1.9.0' ||
      a.sym !== 'ETHUSD' ||
      String(a.tf) !== tf.slice(0, -1) ||
      !(long ? ['trigger_bull', 'trap_long'] : ['trigger_bear', 'trap_short']).includes(a.action) ||
      !levels.every(
        (v, i) => Number.isFinite(v) && v > 0 && (!i || (long ? v > levels[i - 1] : v < levels[i - 1])),
      )
    )
      return state(5);
    const seen = bars?.range(p, last);
    return state(long ? 3 : 4, {
      // 0 means the post-fill path of the entry candle is unknown: the script then skips that candle.
      vnPaperHi: seen?.high ?? 0,
      vnPaperLo: seen?.low ?? 0,
      vnPaperStart: start / 1000,
      vnPaperEntry: a.entry,
      vnPaperSL: a.sl,
      vnPaperT1: a.tp1,
      vnPaperT2: a.tp2,
      vnPaperT3: a.tp3,
    });
  } catch {
    return state(5);
  }
}

// The active trade reconstructed by Pine may predate activation, have been
// rejected, or have been closed manually. Anchor exits before hit detection.
// Keep all native indicators, signal filters and level calculations intact.
const anchor = `
vnPaperState = input.int(0, "ETH Paper state")
vnPaperStart = input.int(0, "ETH Paper start")
vnPaperEntry = input.float(0.0, "ETH Paper entry")
vnPaperSL = input.float(0.0, "ETH Paper SL")
vnPaperT1 = input.float(0.0, "ETH Paper T1")
vnPaperT2 = input.float(0.0, "ETH Paper T2")
vnPaperT3 = input.float(0.0, "ETH Paper T3")
vnPaperHi = input.float(0.0, "ETH Paper entry-bar high after fill")
vnPaperLo = input.float(0.0, "ETH Paper entry-bar low after fill")
bool vnLive = vnPaperState != 0 and syminfo.ticker == "ETHUSD"
bool vnHeld = vnLive and (vnPaperState == 3 or vnPaperState == 4)
bool vnBound = vnHeld and time >= vnPaperStart * 1000
bool vnTail = vnLive and barstate.islast
// On the candle the Paper fill happened in, only prices from the fill onwards count.
bool vnEntryBar = vnBound and time == vnPaperStart * 1000
bool vnSkipBar = vnEntryBar and not (vnPaperHi > 0 and vnPaperLo > 0)
float vnHigh = vnEntryBar and not vnSkipBar ? vnPaperHi : high
float vnLow = vnEntryBar and not vnSkipBar ? vnPaperLo : low
if (vnTail and not vnHeld) or (vnBound and (bar_index == 0 or time[1] < vnPaperStart * 1000))
    activeDir := vnHeld ? (vnPaperState == 3 ? 1 : -1) : 0
    activeEntry := vnHeld ? vnPaperEntry : na
    activeSL := vnHeld ? vnPaperSL : na
    activeTP1 := vnHeld ? vnPaperT1 : na
    activeTP2 := vnHeld ? vnPaperT2 : na
    activeTP3 := vnHeld ? vnPaperT3 : na
    entryBarIdx := vnHeld ? bar_index - 1 : na
    tp1Reached := false
    tp2Reached := false
    tp3Reached := false
    beActive := false

`;

export function syncStrat(source: string) {
  const swap = (a: string, b: string) => {
    if (source.split(a).length !== 2) throw Error('Unexpected STRAT fragment: ' + a);
    source = source.replace(a, () => b);
  };
  const before = (s: string, x: string) => swap(s, x + s);
  before('bool  beActiveAtBarStart', anchor);
  swap(
    'bar_index > entryBarIdx and barstate.isconfirmed',
    'bar_index > entryBarIdx and barstate.isconfirmed and not vnSkipBar',
  );
  swap(
    'bool slHitRaw  = canCheckHit and (activeDir == 1 ? low  <= effectiveSL : high >= effectiveSL)',
    'bool slHitRaw  = canCheckHit and (activeDir == 1 ? vnLow  <= effectiveSL : vnHigh >= effectiveSL)',
  );
  for (const n of [1, 2, 3])
    swap(
      `bool tp${n}HitRaw = canCheckHit and (activeDir == 1 ? high >= activeTP${n}   : low  <= activeTP${n})`,
      `bool tp${n}HitRaw = canCheckHit and (activeDir == 1 ? vnHigh >= activeTP${n}   : vnLow  <= activeTP${n})`,
    );
  before(
    'bool trigBullSig',
    `var int vnArmed = 0
int vnTrigger = 0
int vnEnded = 0
string vnEnd = ""
`,
  );
  swap(
    '        if failedStop\n',
    '        if failedStop\n            vnEnded := vnArmed\n            vnEnd := "invalidated"\n',
  );
  swap(
    '            trigPat := pendName',
    '            vnTrigger := vnArmed\n            trigPat := pendName',
  );
  swap(
    '        else if barsPending >= expiryInput',
    '        else if barsPending >= expiryInput\n            vnEnded := vnArmed\n            vnEnd := "expired"',
  );
  before(
    '        fsmState    := ST_PENDING',
    `        if fsmState == ST_PENDING
            vnEnded := vnArmed
            vnEnd := "replaced"
        vnArmed := time
`,
  );
  const start = 'if enableTradesInput and barstate.isconfirmed and activeDir == 0 and riskAtr > 0';
  const end = '\nbarcolor(colorBarsInput';
  const i = source.indexOf(start),
    j = source.indexOf(end, i);
  if (i < 0 || j < i) throw Error('Missing STRAT trade decision');
  const body = source.slice(i + start.length + 1, j).trimEnd();
  const indented = body
    .split('\n')
    .map((line) => (line ? '    ' + line : ''))
    .join('\n');
  // Try the trap first. A failed trap has no trade side effects. The second
  // pass applies the same author tests to the pattern, with its own anchor.
  swap(
    source.slice(i, j),
    `bool vnLocked = vnBound or (vnTail and vnPaperState != 1)
if vnLocked
    vnBlock := vnPaperState == 2 ? "paper_pending" : vnPaperState == 5 ? "paper_unknown" : "paper_open"
bool vnRetry = vnTail and entryModeInput == "Both" and (trapLongBar or trapShortBar) and (trigBullSig or trigBearSig)
bool vnFallback = false
${start} and not vnLocked
    for vnPass = 0 to (vnRetry ? 1 : 0)
        vnFallback := vnPass == 1
${indented}
        if evLongEntry or evShortEntry
            break
`,
  );
  swap(
    'if allowTrap and (trapLongBar or trapShortBar)',
    'if vnPass == 0 and allowTrap and (trapLongBar or trapShortBar)',
  );
  // Explicitly correlate terminal events to their setup bar, even when
  // another setup is armed on the same candle. No guessed price matching.
  swap('string vnReason) =>', 'string vnReason, int vnOrigin, int vnExpiry) =>');
  swap(
    `+ vnReason + '","ftc":"'`,
    `+ vnReason + '","setupTime":' + str.tostring(vnOrigin) + ',"expiryBars":' + str.tostring(vnExpiry) + ',"ftc":"'`,
  );
  swap('FTC_LBL), vnBlock)', 'FTC_LBL), vnBlock, vnTrigger, expiryInput)');
  swap('FTC_LBL), "setup")', 'FTC_LBL), "setup", time, expiryInput)');
  swap(
    `fireTradeAlert(trigAction, ',"pattern":"'`,
    `fireTradeAlert(trigAction, (vnTail ? ',"setupTime":' + str.tostring(vnTrigger) + ',"fallback":' + str.tostring(vnFallback) : "") + ',"pattern":"'`,
  );
  swap(
    '        alert(msg, alert.freq_once_per_bar)\n\nfireTradeAlert',
    '        alert(msg, alert.freq_all)\n\nfireTradeAlert',
  );
  before(
    'if (setupBullSig or setupBearSig) and setupAlertInput',
    `if vnTail and enableAlertsInput and setupAlertInput and vnEnded > 0 and alertFmtInput == "JSON"
    alert('{"ind":"STRAT","v":"1.9.0","sym":"ETHUSD","action":"setup_end","setupTime":' + str.tostring(vnEnded) + ',"ethReason":"' + vnEnd + '"}', alert.freq_all)

if vnTail and setupAlertInput and fsmState == ST_PENDING and vnArmed > 0 and vnArmed < time
    fireAlert(setupDir > 0 ? "watch_bull" : "watch_bear", pendName, setupDir > 0 ? pendHi : pendLo, setupDir > 0 ? pendLo : pendHi, buildFtc(fV, fG, FTC_LBL), "watch", vnArmed, expiryInput)

`,
  );
  return source;
}
