// Research signals are never appended to a scanner Reading or sent to PaperBook.
import type { Asset, Bar, Frame, Reading } from "../../shared/meme.ts";
import { step } from "../scanners.ts";

export type Sample = { asset: Asset; bars: Bar[]; reading: Reading };
type Direction = 1 | -1;
export type Setup = {
  asset: Asset;
  tf: Frame;
  origin: number;
  at: number;
  sign: Direction;
  ref: number;
  priorActive: number;
  spreadBp: number | null;
  atr: number;
  stop: number;
};
export type Breakout = Pick<Setup, "tf" | "origin" | "sign" | "atr"> & {
  symbol: string;
  id: number;
  level: number;
  next: number;
};

export function signals(samples: Sample[], watches: Breakout[], end: number) {
  const momentum: Setup[] = [],
    band: Setup[] = [],
    next = watches.filter((w) => w.next > end);
  for (const { asset, bars, reading: r } of samples) {
    const { symbol, tf } = r,
      dt = step(tf),
      bar = bars.at(-1)!;
    const setup = (sign: Direction, origin: number, stop: number): Setup => ({
      asset,
      tf,
      origin,
      at: end,
      sign,
      ref: bar.close,
      priorActive: bars.slice(-13, -1).filter((b) => b.volume > 0).length,
      spreadBp: Number.isFinite(r.spread) && r.spread > 0 ? r.spread : null,
      atr: r.atr,
      stop,
    });
    if (!asset.active || asset.maxLev < 5) continue;
    // A missed frame invalidates the old watch. A zero-volume bar uses
    // one of the three available closes but cannot confirm or cancel.
    if (tf === "15m" || tf === "30m") {
      for (const w of watches) {
        if (
          w.symbol !== symbol ||
          w.tf !== tf ||
          w.id !== asset.id ||
          w.next !== end
        )
          continue;
        const d = w.sign,
          distance = d * (bar.close - w.level);
        if (bar.volume > 0) {
          if (distance < 0) {
            const side = d === 1 ? -1 : 1;
            const extreme =
              side === 1
                ? Math.min(...bars.slice(-5).map((b) => b.low))
                : Math.max(...bars.slice(-5).map((b) => b.high));
            const stop =
              Math.round((extreme - side * asset.tick) / asset.tick) *
              asset.tick;
            momentum.push(setup(side, w.origin, stop));
            continue;
          }
          const approach = d === 1 ? bar.low : bar.high;
          if (
            d * (approach - w.level) <= 0.15 * w.atr &&
            distance > 0 &&
            d * (bar.close - bar.open) > 0
          )
            continue;
        }
        if (end < w.origin + 3 * dt) next.push({ ...w, next: end + dt });
      }
    }
    if (!bar.volume) continue;
    for (const t of r.triggers) {
      const sign = t.side === "long" ? 1 : -1;
      if (t.scanner === "Momentum" && (tf === "15m" || tf === "30m")) {
        const prior = bars.slice(-13, -1);
        const level =
          sign === 1
            ? Math.max(...prior.map((b) => b.high))
            : Math.min(...prior.map((b) => b.low));
        next.push({
          symbol,
          id: asset.id,
          tf,
          origin: end,
          next: end + dt,
          sign,
          level,
          atr: r.atr,
        });
      }
      if (
        t.scanner === "Band reclaim" &&
        sign * (bar.close - (sign === 1 ? r.lower : r.upper)) > 0 &&
        r.relative >= 1.5 &&
        bars.slice(-21, -1).some((b) => b.volume > 0)
      ) {
        band.push(setup(sign, end, t.stop));
      }
    }
  }
  return { momentum, band, next };
}

// Use only information available on the confirmation candle. Preserve the
// original simulated fill model in both arms so only selection differs.
export function filterReason(s: Setup) {
  if (s.priorActive < 6) return "thin recent volume";
  if (s.spreadBp == null) return "missing spread";
  const roundTrip =
    s.ref * (Math.max(4, s.spreadBp) / 10000 + 2 * s.asset.fee * 1.18);
  return roundTrip > s.atr ? "spread and fees above ATR" : null;
}
