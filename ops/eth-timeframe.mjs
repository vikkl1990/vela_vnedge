// Offline only. Calibrate the timing of an alternative exit, keeping all
// recorded entries, sizes and original protections. No admission or broker API.
import assert from 'node:assert/strict';
import { fillExit } from '../server/src/paper/logic.ts';
import { priceExit } from '../server/src/paper/exitExecution.ts';
import { fresh, net, sign, applyFunding } from './eth-exit-controls.mjs';
import { stressMove, stressMs } from './eth-momentum.mjs';

export const frames = Object.freeze(['1m', '3m', '5m', '15m', '30m']);
export const candidates = Object.freeze([
  ...frames,
  '1m+3m',
  '1m+5m',
  '3m+5m',
  '5m+15m',
  '15m+30m',
  'own-faster',
  'own-higher',
]);
// Exploratory amendment after seeing historical whipsaws. These choices
// never participate in the locked fit. Signal prices describe direction only.
export const rotation = Object.freeze(['1m', '3m', '5m', '1m+3m', '3m+5m']);
const duration = (f) => parseInt(f, 10) * 60000;

// Use the event itself, never its eventual acceptance or rejection. A
// repeated alert from the same scanner is still just one vote on a bar.
export function readAlerts(snapshot, assigned) {
  const allowed = new Set(assigned.map(([s, f]) => s + '/' + f)),
    ids = new Set(),
    alerts = [],
    errors = {};
  const drop = (k) => {
    errors[k] = (errors[k] ?? 0) + 1;
  };
  for (const s of snapshot.signals) {
    assert(Number.isSafeInteger(s.id) && !ids.has(s.id), 'Bad signal identity');
    ids.add(s.id);
    const tf = s.tf,
      scanner = s.scanner_id,
      side = s.side;
    if (
      s.symbol !== 'ETHUSD' ||
      !frames.includes(tf) ||
      !allowed.has(scanner + '/' + tf) ||
      scanner.includes('machine-learning-rsi') ||
      s.source !== 'alert'
    ) {
      drop('source');
      continue;
    }
    const span = duration(tf),
      close = s.bar_time + span,
      at = Math.max(s.at, s.delivered ?? s.at);
    if (
      ![s.at, s.bar_time, at].every(Number.isSafeInteger) ||
      s.bar_time % span ||
      s.at < close ||
      at >= close + span ||
      s.at < snapshot.start ||
      at >= snapshot.through
    ) {
      drop('clock');
      continue;
    }
    if (
      !['short', 'long'].includes(side) ||
      ![s.price, s.sl].every((x) => Number.isFinite(x) && x > 0) ||
      (side === 'long' ? s.price <= s.sl : s.price >= s.sl)
    ) {
      drop('levels');
      continue;
    }
    alerts.push({ id: s.id, scanner, tf, side, price: s.price, close, at, delivered: s.delivered ?? null });
  }
  alerts.sort((a, b) => a.at - b.at || a.id - b.id);
  return { alerts, errors };
}
function lower(rows, t) {
  let l = 0,
    h = rows.length;
  while (l < h) {
    const mid = (l + h) >>> 1;
    if (rows[mid].at < t) l = mid + 1;
    else h = mid;
  }
  return l;
}
// Only notifications from the latest fully closed bar can vote. A conflicting
// pair from a single scanner cannot add two votes or decide a tie.
function votes(buffer, tf, at, side) {
  const close = Math.floor(at / duration(tf)) * duration(tf);
  const latest = buffer.get(tf);
  const valid = [...(latest?.close === close ? latest.scanners.values() : [])].filter(Boolean);
  const same = valid.filter((x) => x.side === side);
  return 2 * same.length > valid.length ? same : [];
}
function add(buffer, s) {
  const prev = buffer.get(s.tf);
  if (prev && prev.close > s.close) return;
  if (!prev || prev.close < s.close) buffer.set(s.tf, { close: s.close, scanners: new Map() });
  const m = buffer.get(s.tf).scanners;
  if (!m.has(s.scanner)) m.set(s.scanner, s);
  else if (m.get(s.scanner)?.side !== s.side) m.set(s.scanner, null);
}
export function findCues(p, until, alerts) {
  const side = p.side === 'long' ? 'short' : 'long',
    buffer = new Map(),
    out = {};
  const cue = (key, at, parts) => {
    if (out[key]) return;
    out[key] = {
      at,
      ids: parts.map((x) => x.id),
      prices: parts.map((x) => x.price),
      frames: parts.map((x) => x.tf),
      scanners: parts.map((x) => x.scanner),
      clocks: parts.every((x) => x.delivered != null),
    };
  };
  let i = lower(alerts, p.entryAt + 1);
  while (i < alerts.length && alerts[i].at < until) {
    const at = alerts[i].at,
      received = [];
    while (i < alerts.length && alerts[i].at === at) {
      const s = alerts[i++];
      if (s.close <= p.entryAt) continue;
      add(buffer, s);
      received.push(s);
    }
    if (!received.length) continue;
    for (const s of received) {
      if (
        s.scanner !== p.scannerId ||
        s.tf === p.tf ||
        s.side !== side ||
        buffer.get(s.tf)?.scanners.get(s.scanner)?.id !== s.id
      )
        continue;
      cue(duration(s.tf) < duration(p.tf) ? 'own-faster' : 'own-higher', at, [s]);
    }
    const recent = new Set(received.map((s) => s.id));
    const book = new Map(frames.map((f) => [f, votes(buffer, f, at, side)]));
    for (const key of candidates) {
      if (out[key] || key.startsWith('own-')) continue;
      const [a, b] = key.split('+'),
        one = book.get(a),
        two = book.get(b ?? a);
      // A new matching alert must be part of the decision. Expiry alone
      // must never cause an order and one author cannot confirm itself.
      for (const left of one) {
        const right = two.find(
          (x) => x.scanner !== left.scanner && (recent.has(x.id) || recent.has(left.id)),
        );
        if (right) {
          cue(key, at, [left, right]);
          break;
        }
      }
    }
  }
  return out;
}

// Make one decision at the first qualifying reversal. Keep the native
// ladder when either reference is flat or still on the favorable side.
export function rotate(p, cue) {
  return (
    !!cue &&
    cue.prices.length === 2 &&
    cue.prices.every((px) => Number.isFinite(px) && px > 0 && sign(p) * (px - p.entryPrice) < 0)
  );
}

export function firstAction({ p, market }) {
  return Math.min(
    ...[...market.values()].map((x) => x.trigger),
    ...p.fills
      .slice(1)
      .filter((x) => x.reason !== 'funding')
      .map((x) => x.at),
  );
}

export function makeJob(item, key, cue, stress) {
  const { p, cfg } = item,
    until = firstAction(item);
  assert(cue.at > p.entryAt && cue.at < until);
  return {
    item,
    key,
    cue,
    stress,
    ready: cue.at + cfg.latencyMs + (stress ? stressMs : 0),
    until,
    last: cue.at,
  };
}
export function advance(job, e, used) {
  const {
    item: { p, cfg },
    until,
    ready,
    stress,
  } = job;
  if (job.result || e.at < job.cue.at) return;
  if (e.at - job.last > 3000 && job.last + 3000 < until) {
    job.result = { error: 'depth gap' };
    return;
  }
  // Never override an original exit intent, resting fill or stop during
  // the alternative's latency. The earlier native instruction owns it.
  if (e.at >= until) {
    job.result = { native: true };
    return;
  }
  if (e.kind === 'gap') {
    job.result = { error: 'depth interruption' };
    return;
  }
  if (e.at > ready + 3000) {
    job.result = { error: 'missing post-arrival book' };
    return;
  }
  if (e.kind !== 'book') return;
  const b = e.book;
  if (b.exchangeAt < job.cue.at || b.receivedAt < job.cue.at) return;
  const bucket = [job.key, stress, p.side].join('/');
  const offset = used.get(bucket) ?? (p.side === 'long' ? e.bidUsed : e.askUsed);
  assert(Number.isSafeInteger(offset) && offset >= 0);
  const q = priceExit(b, p.side, p.qty, e.at, 1000, offset);
  if (q.qty === p.qty) job.last = e.at;
  if (b.exchangeAt < ready || b.receivedAt < ready) return;
  if (q.qty !== p.qty) {
    job.result = { error: 'insufficient residual depth' };
    return;
  }
  const px = q.price * (1 - sign(p) * (stress ? stressMove : 0)),
    x = fresh(p);
  if (x.liqPrice != null && sign(p) * (px - x.liqPrice) <= 0) {
    job.result = { error: 'liquidation boundary' };
    return;
  }
  for (const f of p.fills.slice(1)) {
    if (f.at > e.at) break;
    assert.equal(f.reason, 'funding');
    applyFunding(x, f, p.qty);
  }
  const fill = fillExit(x, px, p.qty, 'timeframe', e.at, cfg, 'depth');
  assert(x.qtyOpen === 0 && fill.price === px && Number.isFinite(net(x)));
  used.set(bucket, offset + p.qty);
  job.result = {
    at: e.at,
    ready,
    exchange: b.exchangeAt,
    receipt: b.receivedAt,
    qty: p.qty,
    used: offset,
    vwap: q.price,
    price: px,
    net: net(x),
    fee: fill.fee,
    fees: x.fees,
    waived: fill.feeDiscount,
  };
}

export function summarize(rows, key) {
  const r = {
    key,
    count: rows.length,
    paired: 0,
    triggered: 0,
    changed: 0,
    errors: 0,
    improved: 0,
    worse: 0,
    slAvoided: 0,
    slToWin: 0,
    winnersCut: 0,
    winnersLost: 0,
    actual: 0,
    value: 0,
    stressed: 0,
    feesSaved: 0,
    clockPairs: 0,
  };
  const buckets = new Map();
  for (const c of rows) {
    const a = c.tests[key];
    if (a) r.triggered++;
    if (a?.base.error || a?.stress.error) {
      r.errors++;
      continue;
    }
    r.paired++;
    const base = a?.base.net ?? c.actual,
      stress = a?.stress.net ?? c.actual;
    r.actual += c.actual;
    r.value += base;
    r.stressed += stress;
    if (!a) continue;
    const change = base - c.actual;
    if (a.base.net != null) {
      r.changed++;
      r.clockPairs += Number(a.cue.clocks);
      r.improved += Number(change > 1e-8);
      r.worse += Number(change < -1e-8);
      r.slAvoided += Number(c.reason === 'sl');
      r.slToWin += Number(c.reason === 'sl' && c.actual < 0 && base > 0);
      r.winnersCut += Number(c.actual > 0 && change < -1e-8);
      r.winnersLost += Number(c.actual > 0 && base <= 0);
      r.feesSaved += c.fees - a.base.fees;
    }
    const bucket = Math.floor(a.cue.at / 300000),
      v = buckets.get(bucket) ?? [0, 0];
    v[0] += change;
    v[1] += stress - c.actual;
    buckets.set(bucket, v);
  }
  r.delta = r.value - r.actual;
  r.stressDelta = r.stressed - r.actual;
  r.clusters = buckets.size;
  r.withoutBest = r.delta - Math.max(0, ...[...buckets.values()].map((x) => x[0]));
  r.stressWithoutBest = r.stressDelta - Math.max(0, ...[...buckets.values()].map((x) => x[1]));
  return r;
}

// Calibration is a diagnostic, not a release gate. The fallback is the
// original strategy. Do not drop a timeframe when the sample is thin.
export function choose(rows) {
  let best = 'native',
    score = 0;
  for (const key of candidates) {
    const r = summarize(rows, key);
    if (r.changed < 10 || r.errors || r.clusters < 3) continue;
    const candidate = Math.min(r.withoutBest, r.stressWithoutBest);
    if (candidate > score + 1e-8) {
      best = key;
      score = candidate;
    }
  }
  return best;
}
export function cohort(c, cut, boundary) {
  if (!c.verified || c.actual == null || c.reason === 'manual') return 'excluded';
  if (c.model !== 'coordinated-depth-v1') return c.exitAt < boundary ? 'earlier' : 'legacy';
  if (c.exitAt < boundary) return 'excluded';
  if (c.exitAt < cut) return 'train';
  if (c.entryAt >= cut) return 'test';
  return 'crossing';
}

// Descriptive only. Use information delivered strictly before the native
// decision. The entry scanner never confirms itself.
export function context(p, at, alerts) {
  const result = {};
  for (const tf of frames) {
    const span = duration(tf),
      close = Math.floor(at / span) * span;
    const buffer = new Map();
    for (let i = lower(alerts, close); i < alerts.length && alerts[i].at < at; i++) {
      const s = alerts[i];
      if (s.tf === tf && s.close === close && s.scanner !== p.scannerId) add(buffer, s);
    }
    const same = votes(buffer, tf, at, p.side);
    const other = votes(buffer, tf, at, p.side === 'long' ? 'short' : 'long');
    result[tf] = same.length ? 'aligned' : other.length ? 'opposed' : 'neutral';
  }
  return result;
}
