import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { TradeIndicators } from '../../../shared/ethAgents.ts';
import { windows, type Observation } from './ethIndicators.ts';

// A comparison against *completed* Paper trades, never a probability or an order permission.
export type Example = { tf: string; at: number; closed: number; r: number; values: number[] };
const days = 86400000;
export const memoryFormat = 'eth-indicators-1';
export function features(view: TradeIndicators, side: 'long' | 'short') {
  const s = side === 'long' ? 1 : -1;
  return [view.signal, view.context].flatMap((f) => [
    (s * (f.rsi - 50)) / 20,
    (s * (f.rsi - f.previousRsi)) / 10,
    Math.log1p(f.relativeVolume),
    s * Math.tanh(300 * (f.close / f.vwap - 1)),
    s * Math.tanh(300 * (f.ema8 / f.ema21 - 1)),
  ]);
}

// Only pre-start close receipts from the sealed execution archive. They cannot
// stand in for a missing live bar or overwrite the next observed close.
export function loadWarmup(dir: string | undefined, now: number): Observation[] {
  if (!dir) return [];
  try {
    const path = join(dir, 'eth-indicator-warmup.json');
    if (statSync(path).size > 150000) return [];
    const rows = JSON.parse(readFileSync(path, 'utf8'));
    if (
      !Array.isArray(rows) ||
      rows.length > 200 ||
      !rows.every(
        (r) =>
          r.source === 'execution-candles' &&
          r.kind === 'candle_closed' &&
          r.symbol === 'ETHUSD' &&
          r.payload?.symbol === r.symbol &&
          r.receivedAt === r.payload.receivedAt &&
          r.receivedAt < now &&
          r.receivedAt >= now - 24 * 3600000,
      )
    )
      return [];
    return rows.map((r) => r.payload);
  } catch {
    return [];
  }
}
export function loadMemory(dir: string | undefined, now: number): Example[] {
  if (!dir) return [];
  try {
    const path = join(dir, 'eth-indicator-history.json');
    if (statSync(path).size > 1500000) return [];
    const { version, through, rows } = JSON.parse(readFileSync(path, 'utf8'));
    if (
      version !== memoryFormat ||
      !Number.isSafeInteger(through) ||
      through > now ||
      !Array.isArray(rows) ||
      rows.length > 4096 ||
      !rows.every(
        (r: Example) =>
          windows.has(r.tf) &&
          Number.isSafeInteger(r.at) &&
          r.at > 0 &&
          Number.isSafeInteger(r.closed) &&
          r.at < r.closed &&
          r.closed < through &&
          Number.isFinite(r.r) &&
          Array.isArray(r.values) &&
          r.values.length === 10 &&
          r.values.every(Number.isFinite),
      )
    )
      return [];
    return rows;
  } catch {
    return [];
  }
}

// Keep provenance when auditing a historical call without serializing it into the live snapshot.
export function nearestHistory<T extends Example>(
  view: TradeIndicators,
  side: 'long' | 'short',
  at: number,
  rows: T[],
) {
  const values = features(view, side);
  // Avoid multiplying the same impulse by the number of scanners that saw it.
  const distinct = new Map<number, { distance: number; row: T }>();
  for (const row of rows) {
    if (row.tf !== view.signal.tf || row.closed >= at || row.at < at - 7 * days || row.closed <= row.at)
      continue;
    const block = Math.floor(row.at / 300000);
    if (block >= Math.floor(at / 300000)) continue;
    let distance = 0;
    for (let i = 0; i < values.length; i++) distance += (row.values[i] - values[i]) ** 2;
    if (distance < (distinct.get(block)?.distance ?? Infinity)) distinct.set(block, { distance, row });
  }
  if (distinct.size < 24) return [];
  return [...distinct.values()]
    .sort((a, b) => a.distance - b.distance || a.row.at - b.row.at)
    .slice(0, 24)
    .map((x) => x.row);
}

export function compareHistory(
  view: TradeIndicators | null,
  side: 'long' | 'short',
  at: number,
  rows: Example[],
) {
  if (!view) return null;
  const near = nearestHistory(view, side, at, rows);
  if (!near.length) return view;
  const n = near.length;
  const meanR = near.reduce((v, x) => v + x.r, 0) / n;
  const se = Math.sqrt(near.reduce((v, x) => v + (x.r - meanR) ** 2, 0) / (n * (n - 1)));
  const dates = new Set(near.map((x) => Math.floor(x.at / days)));
  const weak = dates.size >= 2 && meanR + se < 0;
  return {
    ...view,
    history: {
      count: n,
      wins: near.filter((r) => r.r > 0).length,
      days: dates.size,
      meanR,
      weak,
      through: Math.max(...near.map((r) => r.closed)),
    },
  };
}
