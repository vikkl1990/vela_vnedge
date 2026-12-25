import type { EthFrameTiming } from '../../../shared/ethFrameTiming.ts';
import type { Db } from '../db.ts';
import { ETH_SCANNER_PAPER_FRAMES, TF_SECONDS, type AppConfig } from '../config.ts';
import { validZeiReading } from '../scanners/ethZeiierman.ts';
import { willyContract } from '../scanners/willyContracts.ts';

export function assignedReaders(cfg: AppConfig, tf: string) {
  return Object.entries(cfg.scanners)
    .filter(
      ([id, sc]) =>
        sc.enabled &&
        !sc.hidden &&
        (willyContract(id) || validZeiReading(id, sc)) &&
        sc.pairs?.some((cell) => cell.symbol === 'ETHUSD' && cell.tf === tf),
    )
    .map(([id]) => id);
}

interface Clock {
  tf: string;
  id: string;
  closeAt: number;
  barTime: number;
  requested: number;
  start: number;
  end: number;
  queue: number;
  funnel: string | null;
}

// Intersect actual worker intervals, never the gap between successive jobs of a frame.
function peakFrames(rows: Clock[]) {
  let peak = 0;
  for (const { start } of rows) {
    const active = rows.filter((r) => r.start <= start && start < r.end);
    peak = Math.max(peak, new Set(active.map((r) => r.tf)).size);
  }
  return peak;
}

export function ethFrameTiming(db: Db, cfg: AppConfig, at = Date.now()): EthFrameTiming {
  const frames = ETH_SCANNER_PAPER_FRAMES.map((tf) => {
    const span = TF_SECONDS[tf] * 1000;
    return { tf, span, closeAt: Math.floor(at / span) * span, ids: new Set(assignedReaders(cfg, tf)) };
  });
  const closes = [...new Set(frames.map((f) => f.closeAt))];
  // The indexed completed_at range bounds the read to the longest frame's candle (four hours).
  // A timing alone cannot distinguish live work from recovery or a warm-up.
  const rows = db.all<Clock>(
    `SELECT t.tf,t.scanner_id id,t.bar_closed_at closeAt,r.bar_time barTime,t.requested_at requested,
     t.started_at start,t.completed_at end,t.queue_ms queue,r.funnel
     FROM scanner_run_timing t CROSS JOIN scanner_runs r
     ON r.scanner_id=t.scanner_id AND r.symbol=t.symbol AND r.tf=t.tf AND r.at=t.requested_at
     WHERE t.completed_at BETWEEN ? AND ? AND t.bar_closed_at IN (${closes.map(() => '?').join(',')})
     AND t.symbol='ETHUSD' AND t.ok=1 AND r.error IS NULL AND t.requested_at>=t.bar_closed_at
     AND t.queued_at>=t.requested_at AND t.started_at>=t.queued_at AND t.completed_at>=t.started_at
     AND t.queue_ms>=0`,
    Math.min(...closes),
    at,
    ...closes,
  );
  const timed: Clock[] = [];
  const summary = frames.map(({ tf, span, closeAt, ids }) => {
    const matched = new Map<string, Clock>();
    for (const r of rows) {
      if (r.tf !== tf || r.closeAt !== closeAt || r.barTime !== closeAt - span || !ids.has(r.id)) continue;
      try {
        const stamp = JSON.parse(r.funnel ?? '{}')?.ethClose;
        if (
          stamp?.source === 'live' &&
          stamp.at === r.requested &&
          Number.isSafeInteger(stamp.completedAt) &&
          stamp.completedAt >= r.end &&
          stamp.completedAt <= at
        )
          matched.set(r.id, r);
      } catch {
        /* Malformed provenance stays unconfirmed. */
      }
    }
    const scans = [...matched.values()];
    timed.push(...scans);
    return {
      tf,
      closeAt,
      assigned: ids.size,
      timed: scans.length,
      firstStartMs: scans.length ? Math.min(...scans.map((r) => r.start - closeAt)) : null,
      maxQueueMs: scans.length ? Math.max(...scans.map((r) => r.queue)) : null,
    };
  });
  const shared = closes
    .map((closeAt) => ({
      closeAt,
      due: frames.filter((f) => f.closeAt === closeAt && f.ids.size).length,
    }))
    .filter((g) => g.due > 1)
    .sort((a, b) => b.due - a.due || b.closeAt - a.closeAt)[0];
  return {
    at,
    frames: summary,
    overlap: shared
      ? { ...shared, peak: peakFrames(timed.filter((r) => r.closeAt === shared.closeAt)) }
      : null,
  };
}
