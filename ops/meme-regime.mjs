// Research features use only the 24 closes saved at the time of a signal.
// No parameters depend on realised P&L or the future holding period.
export function regime(closes) {
  if (
    closes?.length !== 24 ||
    !closes.every((x) => Number.isFinite(x) && x > 0)
  )
    return null;
  const returns = (q) => closes.slice(q).map((v, i) => Math.log(v / closes[i]));
  const variance = (xs) => {
    const mu = xs.reduce((n, v) => n + v, 0) / xs.length;
    return xs.reduce((n, v) => n + (v - mu) ** 2, 0) / (xs.length - 1);
  };
  const r = returns(1),
    base = variance(r.slice(0, 15)),
    all = variance(r);
  if (!(base > 1e-24 && all > 1e-24)) return null;
  const vr = variance(returns(4)) / (4 * all);
  // Sequential log likelihood of a doubling of sigma against the
  // first 15 one-bar log returns. Zero-drift hypothesis for both.
  let c = 0,
    alert = false;
  for (const v of r.slice(15)) {
    c = Math.max(0, c + (3 * v * v) / (8 * base) - Math.log(2));
    if (c >= Math.log(20)) alert = true;
  }
  return { vr, alert };
}
export const regimeNames = [
  "vrAligned",
  "noVolatilityShift",
  "alignedAndNoShift",
];
export function regimeTests(scanner, closes) {
  const state = regime(closes);
  if (!state) return [false, false, false];
  const aligned = scanner === "Band reclaim" ? state.vr < 1 : state.vr > 1;
  return [aligned, !state.alert, aligned && !state.alert];
}
