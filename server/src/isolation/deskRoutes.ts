import { dirname, join } from 'node:path';
import { registerMeme, sendControl } from './memeRoutes.ts';
import { registerTrend } from './trendRoutes.ts';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import type { Extension } from '../api/extensions.ts';
import type { DeskStudy, EthDeskView, SolanaView } from '../../../shared/paperDesks.ts';
import { assignedReaders } from '../api/ethFrameTiming.ts';
import { readAgentLedger } from './ethAgentLedger.ts';
import { attachCalls } from './ethAgentJournal.ts';
import { openProtection } from './ethProtection.ts';
import { lanes, queue, studyLanes } from '../desks/ethRanking.ts';
import { platformBook } from './platformBook.ts';

function load(file: string | undefined) {
  assert(file && file.startsWith('/') && statSync(file).size < 256000);
  return JSON.parse(readFileSync(file, 'utf8'));
}
export function studies(x: any, now: number): DeskStudy[] {
  assert(
    x.version === 1 &&
      x.promotionEligible === false &&
      x.desk === 'eth' &&
      Array.isArray(x.windows) &&
      x.windows.length <= 4,
  );
  let end = 0;
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
  for (const w of x.windows as DeskStudy[]) {
    assert(count(w.start) && count(w.through) && w.start >= end && w.through > w.start && w.through <= now);
    end = w.through;
    assert(
      [w.signals, w.capacity, w.competing, w.decisions].every(count) &&
        w.competing <= w.capacity &&
        w.capacity <= w.signals,
    );
    const labels = ['All', ...studyLanes, 'STRAT Trap 1m'];
    assert(w.groups.length === labels.length);
    assert(w.scanners.length <= 240 && new Set(w.scanners.map((m) => m.group)).size === w.scanners.length);
    for (const g of w.scanners) {
      assert(/^[a-z0-9._-]+ \/ (1|3|5|15|30)m$/.test(g.group));
      labels.push(g.group);
    }
    for (const field of ['paired', 'total'] as const) {
      assert.equal(
        w.scanners.reduce((n, x) => n + x[field], 0),
        w.groups[0][field],
      );
    }
    [...w.groups, ...w.scanners].forEach((m, i) => {
      assert(m.group === labels[i] && count(m.total) && count(m.paired) && m.paired <= m.total);
      for (const a of [m.actual, m.entry, m.exit, m.joint, m.stress, m.reserve]) {
        assert(
          [a.closed, a.skips, a.changed, a.cut, a.wins].every(count) &&
            a.closed + a.skips === m.paired &&
            a.wins <= a.closed &&
            a.cut <= m.actual.wins,
        );
        assert(a.closed ? a.wr === (100 * a.wins) / a.closed : a.wr === null);
        assert(m.paired ? Number.isFinite(a.net) : a.net === null);
      }
    });
  }
  return x.windows;
}
export function solanaSnapshot(x: SolanaView, now: number) {
  assert(
    x.desk === 'solana' &&
      ((x.mode === 'research' && x.paper === undefined) || (x.mode === 'paper' && !!x.paper)) &&
      Number.isSafeInteger(x.at) &&
      x.at <= now &&
      now - x.at <= 45000,
  );
  assert(Number.isSafeInteger(x.slot) && x.slot > 0 && x.rows.length <= 12 && x.excluded.length <= 12);
  assert(x.newPools === null || (x.newPools.at <= x.at && x.newPools.rows.length <= 16));
  const p = x.paper;
  if (p) {
    assert(Number.isSafeInteger(p.start) && p.start > 0 && p.start <= x.at && typeof p.paused === 'boolean');
    assert(
      x.terms.cash === 100000000 &&
        x.terms.ticket === 10000000 &&
        x.terms.latency === 1500 &&
        x.terms.network === 3000,
    );
    assert((p.entry?.id ?? null) === p.exposure);
    if (p.entry) {
      const entry = p.entry;
      assert(
        entry.side === 'buy' &&
          entry.at >= p.start &&
          entry.signal >= p.start &&
          entry.at <= x.at &&
          entry.at >= entry.signal + x.terms.latency &&
          entry.slot <= x.slot &&
          entry.slot > entry.sourceSlot &&
          /^[0-9a-f]{64}$/.test(entry.hash),
      );
      assert(
        p.receipts.some((r) => r.slot === entry.slot && r.hash === entry.hash && r.side === 'buy') ||
          (p.receipts.length === 12 && entry.slot < p.receipts.at(-1)!.slot),
      );
    }
    assert(
      p.receipts.every(
        (r) =>
          r.signal >= p.start &&
          r.network === x.terms.network &&
          Number.isSafeInteger(r.usdc) &&
          /^[1-9]\d*$/.test(r.qty),
      ),
    );
  }
  for (const t of [x.baseline, x.candidate, ...(p ? [p] : [])]) {
    assert(
      t.receipts.length <= 12 &&
        Number.isSafeInteger(t.cash) &&
        t.cash >= 0 &&
        Number.isSafeInteger(t.net) &&
        t.wins <= t.closed,
    );
    if (!t.exposure) assert.equal(t.cash, x.terms.cash + t.net);
    for (const r of t.receipts)
      assert(
        r.slot > r.sourceSlot &&
          r.slot <= x.slot &&
          r.at <= x.at &&
          r.at >= r.signal + x.terms.latency &&
          r.usdc > 0 &&
          /^[0-9a-f]{64}$/.test(r.hash),
      );
  }
  return { ...x, servedAt: now, newPools: x.newPools && now - x.newPools.at > 180000 ? null : x.newPools };
}
const refused = () => Object.assign(Error('Paper desk data unavailable or stale'), { status: 503 });
export const deskRoutes: Extension = (add, app) => {
  if (!app.ethScalpingOnly || !app.db.readOnly) return;
  let cache: EthDeskView | undefined;
  let comparisons: DeskStudy[] = [];
  try {
    comparisons = studies(load(process.env.VNEDGE_PAPER_STUDY), Date.now());
  } catch {
    console.warn('Paper desk study unavailable');
  }
  const allowed = () => {
    const cfg = app.config.get();
    if (
      cfg.runtimeProfile !== 'eth-scalping' ||
      cfg.execution.mode !== 'paper' ||
      cfg.execution.allowProduction !== false ||
      !cfg.ethScannerPaper?.independentSides ||
      cfg.symbols.length !== 1 ||
      cfg.symbols[0] !== 'ETHUSD'
    )
      throw refused();
    return cfg;
  };
  registerMeme(add, allowed);
  registerTrend(add, allowed, process.env.VNEDGE_TREND_VIEW);
  add('GET', '/api/paper/desks/study', () => {
    allowed();
    return comparisons;
  });
  add('GET', '/api/paper/desks/eth', () => {
    const cfg = allowed(),
      at = Date.now();
    if (cache && at >= cache.at && at - cache.at < 2000) return { ...cache, servedAt: at };
    const cells = lanes.flatMap((tf) => assignedReaders(cfg, tf).map((scanner) => ({ tf, scanner })));
    cache = app.db.transaction(() => {
      const { decisions } = readAgentLedger(app.db, cells, at);
      attachCalls(app.db, decisions, at);
      const guard = openProtection(app.db, decisions, at);
      const ranked = queue(decisions, at);
      const rows = ranked.rows.map((r) => ({
        ...r,
        protection: r.position == null ? undefined : guard.get(r.position)?.label,
      }));
      return { desk: 'eth', mode: 'paper', at, ...ranked, rows } as EthDeskView;
    });
    return { ...cache, servedAt: at };
  });
  const solana = () => {
    allowed();
    try {
      return solanaSnapshot(load(process.env.VNEDGE_SOLANA_VIEW), Date.now());
    } catch {
      throw refused();
    }
  };
  add('GET', '/api/paper/desks/solana', solana);
  // One read-only book across the desks. A desk that cannot be read is reported, never guessed.
  add('GET', '/api/paper/platform/book', (_, url) => {
    allowed();
    const view = process.env.VNEDGE_SOLANA_VIEW;
    return platformBook(
      app.db,
      {
        meme: process.env.VNEDGE_MEME_HISTORY ?? '/run/vnedge-meme-paper/history.json',
        solana: view ? join(dirname(view), 'solana-history.json') : undefined,
        trend: join(process.env.VNEDGE_TREND_VIEW ?? '/run/vnedge-trend-paper', 'history.json'),
      },
      url.searchParams,
    );
  });
  add('POST', '/api/paper/desks/solana/control', (_, __, body) => {
    const { paper } = solana();
    if (!paper) throw refused();
    const { action, id } = body ?? {};
    if (
      !['pause', 'resume', 'close'].includes(action) ||
      (action === 'close'
        ? !paper.entry || paper.pending || id !== String(paper.entry.slot)
        : id !== undefined)
    )
      throw Object.assign(Error('Invalid Solana Paper command'), { status: 400 });
    return sendControl(dirname(process.env.VNEDGE_SOLANA_VIEW!), action, id, refused);
  });
};
