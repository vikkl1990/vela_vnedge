// With the last hour's move, when the hour was active. One decision every 15 minutes, held 60 minutes.
const ACTIVE_BPS = 7.2,
  MOVE_BPS = 5;

function orders(m1) {
  const out = [];
  for (let i = 60; i < m1.length; i++) {
    const t = m1[i][0] + 60;
    if (t % 900 || m1[i - 60][0] !== m1[i][0] - 3600) continue;
    let sum = 0,
      sq = 0;
    for (let k = i - 59; k <= i; k++) {
      const r = (m1[k][4] / m1[k - 1][4] - 1) * 1e4;
      sum += r;
      sq += r * r;
    }
    const sd = Math.sqrt(sq / 60 - (sum / 60) ** 2),
      move = (m1[i][4] / m1[i - 60][4] - 1) * 1e4;
    if (sd < ACTIVE_BPS || Math.abs(move) < MOVE_BPS) continue;
    out.push({ side: move > 0 ? 'long' : 'short', at: t, entry: 'market', holdMin: 60 });
  }
  return out;
}

export default [
  {
    id: 'active-hour-momentum',
    title: 'With the last hour, in an active hour, hold 60 min',
    source: 'Signal context study of 27 Dec 2026: positive after fees over 16 days of recorded entries',
    why: 'Volatile hours trend: a move with volume behind it continues into the next hour.',
    loser: 'Traders fading a strong hour.',
    run: (ctx) => orders(ctx.m1),
  },
];
