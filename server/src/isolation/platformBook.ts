// One read-only book across the four Paper desks. ETH comes from the read-only journal tables;
// Meme, Solana and Trend come from the history files their own services publish. No route here writes,
// and nothing here can reach a desk's control socket.
import { lstatSync, readFileSync } from 'node:fs';
import type { Db } from '../db.ts';
import {
  BOOK_DESKS,
  istDate,
  istStart,
  type BookDay,
  type BookDesk,
  type BookDeskState,
  type BookStrategy,
  type BookTrade,
  type DeskHistory,
  type PlatformBook,
} from '../../../shared/platformBook.ts';

const DAY = 86_400_000;
const MAX_DAYS = 92;
const invalid = (m: string) => Object.assign(Error(m), { status: 400 });

export function readHistory(file: string | undefined, desk: BookDesk, now: number): DeskHistory | null {
  try {
    if (!file?.startsWith('/')) return null;
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 4_000_000) return null;
    const x: DeskHistory = JSON.parse(readFileSync(file, 'utf8'));
    // Published every few seconds; a file this old means the desk's service is down.
    if (
      x.version !== 1 ||
      x.desk !== desk ||
      !Number.isSafeInteger(x.at) ||
      x.at > now + 1000 ||
      now - x.at > 120_000 ||
      !Array.isArray(x.days) ||
      !Array.isArray(x.trades) ||
      !x.trades.every((t) => t.desk === desk && Number.isFinite(t.net) && Number.isSafeInteger(t.exitAt))
    )
      return null;
    return x;
  } catch {
    return null;
  }
}

type EthRow = {
  id: number;
  scanner: string;
  name: string;
  tf: string;
  side: 'long' | 'short';
  entryAt: number;
  exitAt: number;
  entryPrice: number | null;
  exitPrice: number | null;
  realized: number | null;
  fees: number | null;
  risk: number | null;
  reason: string | null;
  pending: number;
};
/** Same record and the same net as the ETH journal: realized minus fees, closed Paper positions only. */
function ethHistory(db: Db, from: number, to: number, now: number) {
  const rows = db.all<EthRow>(
    `SELECT p.id,p.scanner_id scanner,p.scanner_name name,p.tf,p.side,p.entry_at entryAt,p.exit_at exitAt,
      p.entry_price entryPrice,p.exit_price exitPrice,p.realized_pnl realized,p.fees,p.risk_amount risk,p.exit_reason reason,
      EXISTS(SELECT 1 FROM execution_accounting a WHERE a.position_id=p.id AND a.state!='complete') pending
     FROM positions p WHERE p.bt=0 AND p.status='closed' AND p.symbol='ETHUSD' AND p.exit_at>=? AND p.exit_at<?
     ORDER BY p.exit_at,p.id`,
    from,
    to,
  );
  const trades: BookTrade[] = [];
  let pending = 0;
  for (const r of rows) {
    if (r.pending || !Number.isFinite(r.realized) || !Number.isFinite(r.fees)) {
      pending++;
      continue;
    }
    const net = r.realized! - r.fees!;
    trades.push({
      desk: 'eth',
      id: String(r.id),
      market: 'ETHUSD',
      strategy: r.name || r.scanner,
      tf: r.tf,
      side: r.side,
      entryAt: r.entryAt,
      exitAt: r.exitAt,
      entryPrice: r.entryPrice,
      exitPrice: r.exitPrice,
      fees: r.fees,
      net,
      r: r.risk && r.risk > 0 ? net / r.risk : null,
      reason: r.reason ?? '',
    });
  }
  return { trades, pending, at: now };
}

function dayRows(trades: BookTrade[]): BookDay[] {
  const days = new Map<string, BookDay>();
  for (const t of trades) {
    const date = istDate(t.exitAt);
    const d = days.get(date) ?? { date, closed: 0, wins: 0, net: 0, fees: 0 };
    d.closed++;
    if (t.net > 0) d.wins++;
    d.net += t.net;
    d.fees += t.fees ?? 0;
    days.set(date, d);
  }
  return [...days.values()];
}

export function platformBook(
  db: Db,
  files: Partial<Record<Exclude<BookDesk, 'eth'>, string>>,
  q: URLSearchParams,
  now = Date.now(),
): PlatformBook {
  const today = istDate(now);
  const from = q.get('from') || q.get('date') || today,
    to = q.get('to') || q.get('date') || from;
  if (![from, to].every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(istStart(d))))
    throw invalid('Dates must be YYYY-MM-DD');
  const start = istStart(from),
    end = istStart(to) + DAY;
  if (end <= start || end - start > MAX_DAYS * DAY) throw invalid(`Choose a range of 1 to ${MAX_DAYS} days`);
  const only = q.get('desk');
  if (only && !BOOK_DESKS.includes(only as BookDesk)) throw invalid('Unknown desk');
  const strategy = q.get('strategy');
  const limit = Math.min(Math.max(Number(q.get('limit')) || 200, 1), 1000);

  const desks: BookDeskState[] = [];
  const days: PlatformBook['days'] = [];
  let trades: BookTrade[] = [];
  for (const desk of BOOK_DESKS) {
    if (only && only !== desk) continue;
    let state: BookDeskState = {
      desk,
      ok: false,
      at: null,
      currency: desk === 'solana' ? 'USDC' : 'USD',
      closed: 0,
      wins: 0,
      net: 0,
      fees: 0,
      pending: 0,
      tradesFrom: null,
    };
    let mine: BookTrade[] = [],
      perDay: BookDay[] = [];
    if (desk === 'eth') {
      const eth = db.transaction(() => ethHistory(db, start, end, now));
      mine = eth.trades;
      perDay = dayRows(mine);
      state = { ...state, ok: true, at: eth.at, pending: eth.pending, tradesFrom: start };
    } else {
      const h = readHistory(files[desk], desk, now);
      if (h) {
        mine = h.trades.filter((t) => t.exitAt >= start && t.exitAt < end);
        // Day totals cover the whole ledger; the trade list only reaches back to `since`.
        perDay = h.days.filter((d) => d.date >= from && d.date <= to);
        state = { ...state, ok: true, at: h.at, currency: h.currency, tradesFrom: Math.max(h.since, start) };
      }
    }
    for (const d of perDay) {
      state.closed += d.closed;
      state.wins += d.wins;
      state.net += d.net;
      state.fees += d.fees;
      days.push({ ...d, desk });
    }
    desks.push(state);
    trades = trades.concat(mine);
  }
  const groups = new Map<string, BookStrategy>();
  for (const t of trades) {
    const key = [t.desk, t.strategy, t.tf ?? ''].join('\u0000');
    const g = groups.get(key) ?? {
      desk: t.desk,
      strategy: t.strategy,
      tf: t.tf,
      closed: 0,
      wins: 0,
      net: 0,
      fees: 0,
      sumR: null,
    };
    g.closed++;
    if (t.net > 0) g.wins++;
    g.net += t.net;
    g.fees += t.fees ?? 0;
    if (t.r !== null) g.sumR = (g.sumR ?? 0) + t.r;
    groups.set(key, g);
  }
  const listed = strategy ? trades.filter((t) => t.strategy === strategy) : trades;
  listed.sort((a, b) => b.exitAt - a.exitAt || a.desk.localeCompare(b.desk) || b.id.localeCompare(a.id));
  return {
    at: now,
    from,
    to,
    desks,
    days: days.sort((a, b) => b.date.localeCompare(a.date) || a.desk.localeCompare(b.desk)),
    strategies: [...groups.values()].sort((a, b) => a.net - b.net),
    trades: listed.slice(0, limit),
    total: listed.length,
  };
}
