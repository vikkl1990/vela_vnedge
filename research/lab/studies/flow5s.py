"""Which scalping logic has edge before fees? Trade flow and price at 5-second resolution, ETHUSD, 2026.

State at each 5-second step from what has already traded: who is hitting (flow), how hard (volume surge),
what price just did (1 min, 15 min) and where it sits in its 15-minute range. Outcome: the move over the
next 15 s to 15 min, entered one step (5 s) late so a stale last price cannot flatter it.
Training: before 10 Sep. Holdout: 10 Sep to 11 Dec, looked at once for the states chosen in training.
"""
import os
import csv, math, collections, itertools, json, sys
from array import array

ROOT = os.environ.get('LAB_STUDY_DATA', './').rstrip('/') + '/'
T0 = 1767225600; HOLD = 1789171200
P = array('d'); BV = array('d'); SV = array('d')
last_t = T0 - 5; last_p = None
with open(ROOT + 'bars5s.csv') as f:
    for r in csv.reader(f):
        t = int(r[0]); p = float(r[1])
        if last_p is None: last_p = p
        gap = (t - last_t) // 5 - 1
        if gap > 0:
            P.extend([last_p] * gap); BV.extend([0.0] * gap); SV.extend([0.0] * gap)
        P.append(p); BV.append(float(r[2])); SV.append(float(r[3]))
        last_t = t; last_p = p
N = len(P)
print(f'5-second steps {N:,} ({N*5/86400:.0f} days)', flush=True)
cb = array('d', [0.0]) ; cs = array('d', [0.0])
for i in range(N):
    cb.append(cb[i] + BV[i]); cs.append(cs[i] + SV[i])
def win(c, i, n): return c[i + 1] - c[i + 1 - n]

# rolling 15-minute high/low with monotonic deques
from collections import deque
HI = array('d', [0.0] * N); LO = array('d', [0.0] * N)
dq_h = deque(); dq_l = deque(); W = 180
for i in range(N):
    p = P[i]
    while dq_h and P[dq_h[-1]] <= p: dq_h.pop()
    dq_h.append(i)
    while dq_l and P[dq_l[-1]] >= p: dq_l.pop()
    dq_l.append(i)
    if dq_h[0] <= i - W: dq_h.popleft()
    if dq_l[0] <= i - W: dq_l.popleft()
    HI[i] = P[dq_h[0]]; LO[i] = P[dq_l[0]]
print('rolling ranges done', flush=True)

FEATS = ['flow 1 min', 'volume', 'last 1 min', 'last 15 min', 'place in 15-min range', 'flow 15 s vs 5 min']
SIZES = [5, 4, 5, 3, 5, 3]
NAMES = [
    ['heavy selling', 'selling', 'balanced', 'buying', 'heavy buying'],
    ['quiet', 'normal', 'busy (2-4x)', 'surge (4x+)'],
    ['fell 15+ bps', 'fell 5-15', 'flat', 'rose 5-15', 'rose 15+ bps'],
    ['down 30+ bps', 'flat', 'up 30+ bps'],
    ['at the low', 'lower third', 'middle', 'upper third', 'at the high'],
    ['flow turned to selling', 'no turn', 'flow turned to buying'],
]
def state(i):
    b = win(cb, i, 12); s = win(cs, i, 12); v = b + s
    imb = (b - s) / v if v > 0 else 0.0
    f0 = 0 if imb < -0.5 else 1 if imb < -0.15 else 2 if imb <= 0.15 else 3 if imb <= 0.5 else 4
    hour = (win(cb, i, 720) + win(cs, i, 720)) / 60.0
    x = v / hour if hour > 0 else 1.0
    f1 = 0 if x < 0.5 else 1 if x < 2 else 2 if x < 4 else 3
    r60 = (P[i] / P[i - 12] - 1) * 1e4
    f2 = 0 if r60 < -15 else 1 if r60 < -5 else 2 if r60 <= 5 else 3 if r60 <= 15 else 4
    r900 = (P[i] / P[i - 180] - 1) * 1e4
    f3 = 0 if r900 < -30 else 1 if r900 <= 30 else 2
    rng = HI[i] - LO[i]
    pos = (P[i] - LO[i]) / rng if rng > 0 else 0.5
    f4 = 0 if pos <= 0.02 else 1 if pos < 0.34 else 2 if pos <= 0.66 else 3 if pos < 0.98 else 4
    b3 = win(cb, i, 3); s3 = win(cs, i, 3); v3 = b3 + s3
    i15 = (b3 - s3) / v3 if v3 > 0 else 0.0
    b300 = win(cb, i, 60); s300 = win(cs, i, 60); v300 = b300 + s300
    i300 = (b300 - s300) / v300 if v300 > 0 else 0.0
    f5 = 0 if (i15 < -0.5 and i300 > 0.15) else 2 if (i15 > 0.5 and i300 < -0.15) else 1
    return ((((f0 * 4 + f1) * 5 + f2) * 3 + f3) * 5 + f4) * 3 + f5
def unpack(code):
    out = []
    for size in reversed(SIZES):
        out.append(code % size); code //= size
    return out[::-1]
NSTATE = 5 * 4 * 5 * 3 * 5 * 3
HZ = (3, 12, 60, 180)  # 15 s, 1 min, 5 min, 15 min, in steps
HN = ['15 s', '1 min', '5 min', '15 min']

# one table: (part, day, state) -> [n, sum for each horizon]
table = {}
for i in range(720, N - 182):
    t = T0 + i * 5
    c = state(i)
    e = P[i + 1]  # entered one step late
    key = ((1 if t >= HOLD else 0), t // 86400, c)
    row = table.get(key)
    if row is None: row = table[key] = [0, 0.0, 0.0, 0.0, 0.0]
    row[0] += 1
    for k, h in enumerate(HZ):
        row[k + 1] += (P[i + 1 + h] / e - 1) * 1e4
print(f'state table rows {len(table):,}', flush=True)

days_tr = sorted({d for (p, d, c) in table if p == 0}); mid = days_tr[len(days_tr) // 2]
def roll(part, feats):
    """Aggregate to (bucket combo) -> {day: [n, sums...]} for a subset of features."""
    out = collections.defaultdict(dict)
    for (p, d, c), row in table.items():
        if p != part: continue
        u = unpack(c); key = tuple(u[f] for f in feats)
        cur = out[key].get(d)
        if cur is None: out[key][d] = list(row)
        else:
            for k in range(5): cur[k] += row[k]
    return out
def stat(daymap, k, sign=1):
    n = sum(r[0] for r in daymap.values()); s = sum(r[k + 1] for r in daymap.values()) * sign
    v = [r[k + 1] * sign for r in daymap.values()]; m = sum(v) / len(v)
    sd = math.sqrt(sum((a - m) ** 2 for a in v) / max(1, len(v) - 1))
    return n, s / n if n else 0.0, (m / (sd / math.sqrt(len(v))) if sd and len(v) >= 10 else 0.0)

subsets = [c for r in (1, 2, 3) for c in itertools.combinations(range(6), r)]
picked = []; tested = 0
MIN_N, MIN_BPS, MIN_T = 3000, 2.5, 4.0
train_cache = {}
for feats in subsets:
    agg = roll(0, feats); train_cache[feats] = agg
    for key, daymap in agg.items():
        for k in range(4):
            n, m, t = stat(daymap, k)
            if n < MIN_N: continue
            tested += 1
            if abs(m) < MIN_BPS or abs(t) < MIN_T: continue
            sign = 1 if m > 0 else -1
            a = {d: r for d, r in daymap.items() if d < mid}; b = {d: r for d, r in daymap.items() if d >= mid}
            if not a or not b or stat(a, k, sign)[1] <= 0 or stat(b, k, sign)[1] <= 0: continue
            picked.append((feats, key, k, sign, n, abs(m), abs(t), len(daymap)))
print(f'\nstates with {MIN_N:,}+ steps, over 4 holding times: {tested:,}; chosen in training ({MIN_BPS}+ bps either way, day t {MIN_T}+, both halves agree): {len(picked)}')
print(f'  by chance at that t you would expect about {tested*0.00006:.1f}')
print('  by holding time:', dict(collections.Counter(HN[p[2]] for p in picked)), '| buy:', sum(1 for p in picked if p[3] > 0), 'sell:', sum(1 for p in picked if p[3] < 0))

hold_cache = {}
rows = []
for feats, key, k, sign, n, m, t, nd in picked:
    if feats not in hold_cache: hold_cache[feats] = roll(1, feats)
    dm = hold_cache[feats].get(key)
    if not dm: rows.append((feats, key, k, sign, n, m, t, nd, 0, 0.0, 0.0, 0)); continue
    hn, hm, ht = stat(dm, k, sign)
    rows.append((feats, key, k, sign, n, m, t, nd, hn, hm, ht, len(dm)))
ok = [r for r in rows if r[8] >= 1000]
pos = [r for r in ok if r[9] > 0]; strong = [r for r in ok if r[9] >= MIN_BPS and r[10] >= 2]
hm = sorted(r[9] for r in ok)
print(f'\nHOLDOUT: {len(ok)} of {len(rows)} chosen had 1,000+ steps. In the chosen direction: positive {len(pos)} ({len(pos)/max(1,len(ok))*100:.0f}%); {MIN_BPS}+ bps with day t 2+: {len(strong)}')
if hm: print(f'  holdout result: median {hm[len(hm)//2]:+.2f} bps, quarter below {hm[len(hm)//4]:+.2f}, quarter above {hm[3*len(hm)//4]:+.2f}; training median {sorted(r[5] for r in ok)[len(ok)//2]:.2f}')
def label(feats, key): return '; '.join(f'{FEATS[f]}: {NAMES[f][b]}' for f, b in zip(feats, key))
print('\nStates that held up, strongest on the holdout first (bps before fees, entered 5 s late):')
strong.sort(key=lambda r: -r[10])
out = []
for feats, key, k, sign, n, m, t, nd, hn, hmm, ht, hd in strong[:30]:
    per_day = hn / max(1, hd)
    print(f'  {"BUY " if sign>0 else "SELL"} hold {HN[k]:6s} | {label(feats,key)[:120]:120s} | train n={n:7,} {m:5.2f} (t {t:4.1f}) | hold n={hn:7,} {hmm:+5.2f} (t {ht:+4.1f}), {per_day:6.0f} steps/day on {hd} days')
    out.append({'side': 'buy' if sign > 0 else 'sell', 'hold': HN[k], 'state': label(feats, key), 'train_n': n, 'train_bps': m, 'hold_n': hn, 'hold_bps': hmm, 'hold_t': ht, 'hold_days': hd})
json.dump(out, open(ROOT + 'chartfix/flow5s_strong.json', 'w'), indent=1)
print('\nThe strongest single-feature readings in training (15-min hold), for orientation:')
for f in range(6):
    agg = train_cache[(f,)]
    print('  ' + FEATS[f] + ': ' + ' | '.join(f'{NAMES[f][key[0]]} {stat(dm,3)[1]:+.2f}' for key, dm in sorted(agg.items())))
import pickle
pickle.dump(table, open(ROOT + 'chartfix/flow5s_table.pkl', 'wb'))
