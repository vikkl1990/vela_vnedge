// Sweep + IFVG + CISD with a retest entry at 1:2.
// 1. a bar trades through a confirmed swing low  2. a close back above a bearish gap from the leg down
// 3. a close above the open of the down run that made the low  4. a resting limit at the top of that gap,
// stop one tick under the sweep, target 2R. Shorts are the mirror.
const TICK = 0.05;

function orders(bars, minutes, { piv = 5, leg = 20, confirm = 20, retest = 20 } = {}) {
  const out = [],
    step = minutes * 60;
  for (const side of ['long', 'short']) {
    const d = side === 'long' ? 1 : -1;
    const O = bars.map((b) => b[1] * d),
      C = bars.map((b) => b[4] * d),
      H = bars.map((b) => (d > 0 ? b[2] : -b[3])),
      L = bars.map((b) => (d > 0 ? b[3] : -b[2]));
    let swings = [];
    const used = new Set();
    for (let i = 0; i < bars.length; i++) {
      const p = i - piv;
      if (p >= piv) {
        let pivot = true;
        for (let q = p - piv; q <= p + piv && pivot; q++) if (q !== p && L[q] <= L[p]) pivot = false;
        if (pivot) swings.push([L[p], p]);
      }
      swings = swings.filter((s) => i - s[1] <= 200);
      const swept = swings.some((s) => L[i] < s[0]);
      swings = swings.filter((s) => L[i] >= s[0]);
      if (!swept) continue;
      let gap = null;
      for (let j = i; j > Math.max(2, i - leg) && !gap; j--) {
        if (L[j - 2] <= H[j]) continue;
        let open = true;
        for (let q = j; q <= i && open; q++) if (C[q] > L[j - 2]) open = false;
        if (open) gap = L[j - 2];
      }
      if (gap === null) continue;
      let k = i;
      while (k > 0 && C[k - 1] < O[k - 1] && i - k < leg) k--;
      const cisd = O[k];
      let low = L[i],
        got2 = false,
        got3 = false,
        done = -1;
      for (let m = i + 1; m < Math.min(bars.length, i + 1 + confirm) && done < 0; m++) {
        low = Math.min(low, L[m]);
        if (C[m] > gap) got2 = true;
        if (C[m] > cisd) got3 = true;
        if (got2 && got3) done = m;
      }
      if (done < 0) continue;
      const stop = low - TICK,
        key = `${gap.toFixed(2)}:${Math.floor(bars[i][0] / (step * leg))}`;
      if (gap <= stop || used.has(key)) continue;
      used.add(key);
      const target = gap + 2 * (gap - stop);
      out.push({
        side,
        at: bars[done][0] + step,
        entry: gap * d,
        stop: stop * d,
        target: target * d,
        expireMin: retest * minutes,
        holdMin: 7 * 24 * 60,
      });
    }
  }
  return out;
}

const card = {
  source: 'Pasted checklist, 27 Dec 2026 ("Sweep + IFVG + CISD, 4 boxes")',
  why: 'Stops under an old low are taken, price reclaims the gap, and late sellers are trapped.',
  loser: 'Traders who sold the break of the old low.',
};
export default [30, 60].map((minutes) => ({
  id: `sweep-ifvg-cisd-${minutes}m`,
  title: `Sweep + IFVG + CISD retest, ${minutes}m`,
  ...card,
  // Recorded live by the setup watcher (decision 387); it places nothing.
  live: true,
  run: (ctx) => orders(ctx.frame(minutes), minutes),
}));
