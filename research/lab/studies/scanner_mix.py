"""Mix and match: find edge BEFORE fees on a full year of scanner signals, then check it on held-back
months, and only then add fees. Pure Python.

Signals: every entry event from the year replay (37 scanners x 5 timeframes, 22 Jan to 11 Dec 2026).
Outcome: the move in the signal's direction from the close of its bar, 30 minutes later (also 5, 15, 60).
Training: before 10 Sep 2026. Holdout: from 10 Sep, looked at once for the cells chosen in training.
"""
import os
import json, glob, os, re, math, collections, csv, itertools, sys

ROOT = os.environ.get('LAB_STUDY_DATA', './').rstrip('/') + '/'
HOLD = 1789171200  # 2026-09-10 00:00 UTC
TFS = {'1m': 60, '3m': 180, '5m': 300, '15m': 900, '30m': 1800}

# ---- minute grid
px = {}
for p in (ROOT + 'flow1m.csv', ROOT + 'sweep/recent1m.csv'):
    for r in csv.reader(open(p)):
        px[int(r[0])] = (float(r[2]), float(r[3]), float(r[4]))
T0 = min(px); T1 = max(px); N = (T1 - T0) // 60 + 1
C = [None] * N; H = [None] * N; L = [None] * N
for t, (h, l, c) in px.items():
    i = (t - T0) // 60; C[i] = c; H[i] = h; L[i] = l
# rolling one-hour volatility of one-minute moves, valid only on a whole hour
R = [None] * N
for i in range(1, N):
    if C[i] and C[i - 1]: R[i] = (C[i] / C[i - 1] - 1) * 1e4
cs = [0.0] * (N + 1); cq = [0.0] * (N + 1); cn = [0] * (N + 1)
for i in range(N):
    r = R[i]
    cs[i + 1] = cs[i] + (r or 0.0); cq[i + 1] = cq[i] + (r * r if r is not None else 0.0); cn[i + 1] = cn[i] + (r is not None)
def vol(i):
    if i < 60 or cn[i + 1] - cn[i - 59] < 60: return None
    s = cs[i + 1] - cs[i - 59]; q = cq[i + 1] - cq[i - 59]
    return math.sqrt(max(0.0, q / 60 - (s / 60) ** 2))
def idx(t):  # index of the bar that closes at t
    i = (t - 60 - T0) // 60
    return i if 0 <= i < N and C[i] else None

# ---- signals
norm = lambda s: re.sub(r'\s+', ' ', re.sub(r'[^A-Za-z ]+', ' ', s or '')).strip().lower()[:36]
sig = []
for q in (1, 2, 3, 4):
    for f in glob.glob(ROOT + f'year/events-q{q}/*.json'):
        d = json.load(open(f)); tf = d['tf']; sc = d['scanner']
        if tf not in TFS: continue
        for e in d['events']:
            if e.get('kind') != 'entry' or e.get('side') not in ('long', 'short'): continue
            t = e['barTime'] // 1000 + TFS[tf]
            i = idx(t)
            if i is None or i + 60 >= N or not C[i + 30]: continue
            sig.append([t, i, sc, tf, 1 if e['side'] == 'long' else -1, norm(e.get('label')), e.get('sl'), e.get('price')])
sig.sort()
print(f'entry signals with prices: {len(sig)}; scanners {len(set(s[2] for s in sig))}; {min(s[0] for s in sig)} to {max(s[0] for s in sig)}', flush=True)

# ---- agreement: other scanners on the same / other side in the five minutes up to the signal
same = [0] * len(sig); opp = [0] * len(sig)
lo = 0
win = collections.deque()
for k, s in enumerate(sig):
    t = s[0]
    while win and sig[win[0]][0] < t - 300: win.popleft()
    a = set(); b = set()
    for j in win:
        if sig[j][2] == s[2]: continue
        (a if sig[j][4] == s[4] else b).add(sig[j][2])
    same[k] = len(a); opp[k] = len(b)
    win.append(k)

def mom(i, mins, side):
    j = i - mins
    if j < 0 or not C[j]: return 'na'
    m = (C[i] / C[j] - 1) * 1e4 * side
    return 'with' if m > 5 else 'against' if m < -5 else 'flat'
def feats(k):
    t, i, sc, tf, side, label, sl, price = sig[k]
    v = vol(i)
    stop = abs(C[i] - sl) / C[i] * 1e4 if sl and ((sl < C[i]) if side > 0 else (sl > C[i])) else None
    h = (t % 86400) // 3600
    return {
        'side': 'long' if side > 0 else 'short',
        'hour1': mom(i, 60, side), 'hour4': mom(i, 240, side), 'day': mom(i, 1440, side),
        'vol': 'na' if v is None else 'quiet' if v < 4.9 else 'active' if v >= 7.2 else 'mid',
        'session': 'asia' if h < 7 else 'europe' if h < 13 else 'us' if h < 21 else 'late',
        'agree': '0' if same[k] == 0 else '1-2' if same[k] <= 2 else '3+',
        'oppose': '0' if opp[k] == 0 else '1+',
        'stop': 'none' if stop is None else '<15' if stop < 15 else '15-40' if stop < 40 else '40-100' if stop < 100 else '100+',
    }
def out(k, mins):
    t, i, sc, tf, side = sig[k][:5]
    j = i + mins
    return (C[j] / C[i] - 1) * 1e4 * side if j < N and C[j] else None

FEATS = ['side', 'hour1', 'hour4', 'day', 'vol', 'session', 'agree', 'oppose', 'stop']
PAIRS = list(itertools.combinations(FEATS, 2))

class Acc:
    __slots__ = ('n', 's', 'days', 'h')
    def __init__(self): self.n = 0; self.s = 0.0; self.days = {}; self.h = [0, 0.0, 0, 0.0]
    def add(self, t, x, second):
        self.n += 1; self.s += x
        d = t // 86400; self.days[d] = self.days.get(d, 0.0) + x
        self.h[2 if second else 0] += 1; self.h[3 if second else 1] += x
    def t(self):
        v = list(self.days.values()); n = len(v)
        if n < 10: return 0.0
        m = sum(v) / n; sd = math.sqrt(sum((a - m) ** 2 for a in v) / (n - 1))
        return m / (sd / math.sqrt(n)) if sd else 0.0

def cells(k, f):
    sc, tf, label = sig[k][2], sig[k][3], sig[k][5]
    yield ('scanner+tf', sc, tf)
    yield ('scanner+tf+signal', sc, tf, label)
    yield ('tf', tf)
    for a in FEATS:
        yield ('tf+1', tf, a, f[a])
        yield ('scanner+tf+1', sc, tf, a, f[a])
    for a, b in PAIRS:
        yield ('tf+2', tf, a, f[a], b, f[b])
        yield ('scanner+tf+2', sc, tf, a, f[a], b, f[b])


HZ = (5, 15, 30, 60)
train = collections.defaultdict(Acc)
tr_idx = [k for k in range(len(sig)) if sig[k][0] < HOLD]
mid = sig[tr_idx[len(tr_idx) // 2]][0]
for k in tr_idx:
    f = feats(k)
    xs = [out(k, m) for m in HZ]
    for c in cells(k, f):
        for m, x in zip(HZ, xs):
            if x is not None: train[(m,) + c].add(sig[k][0], x, sig[k][0] >= mid)
MIN_N, MIN_BPS, MIN_T = 300, 3.0, 3.0
tested = sum(1 for a in train.values() if a.n >= MIN_N)
picked = []
for c, a in train.items():
    if a.n < MIN_N: continue
    m = a.s / a.n; t = a.t()
    if abs(m) < MIN_BPS or abs(t) < MIN_T or m * t <= 0: continue
    if not (a.h[0] and a.h[2] and (a.h[1] / a.h[0]) * m > 0 and (a.h[3] / a.h[2]) * m > 0): continue
    picked.append((c, a, 1 if m > 0 else -1))
print(f'combinations with {MIN_N}+ signals, over 4 holding times: {tested}')
print(f'chosen in training (3+ bps either way, day t 3+, both halves agree): {len(picked)} | follow the signal: {sum(1 for p in picked if p[2]>0)}, fade it: {sum(1 for p in picked if p[2]<0)}')
print(f'  by chance alone at t 3+ you would expect about {tested*0.0027:.0f} of {tested}')
print('  by holding time:', dict(collections.Counter(p[0][0] for p in picked)), '| by family:', dict(collections.Counter(p[0][1] for p in picked)))
chosen = {c: d for c, a, d in picked}
hold = collections.defaultdict(Acc); mae = collections.defaultdict(list)
for k in range(len(sig)):
    if sig[k][0] < HOLD: continue
    f = feats(k); xs = [out(k, m) for m in HZ]
    for c in cells(k, f):
        for m, x in zip(HZ, xs):
            key = (m,) + c
            if key in chosen and x is not None:
                hold[key].add(sig[k][0], x * chosen[key], False)
                if m == 30:
                    i = sig[k][1]; side = sig[k][4] * chosen[key]
                    hi = max(H[j] for j in range(i + 1, i + 31) if H[j]); lw = min(L[j] for j in range(i + 1, i + 31) if L[j])
                    mae[key].append(((lw if side > 0 else hi) / C[i] - 1) * 1e4 * side)
rows = [(c, a, d, hold.get(c)) for c, a, d in picked]
enough = [r for r in rows if r[3] and r[3].n >= 100]
pos = [r for r in enough if r[3].s > 0]
strong = [r for r in enough if r[3].s / r[3].n >= MIN_BPS and r[3].t() >= 2]
hm = sorted(r[3].s / r[3].n for r in enough)
print(f'\nHOLDOUT: {len(enough)} of {len(rows)} chosen had 100+ signals. In the chosen direction: positive {len(pos)} ({len(pos)/max(1,len(enough))*100:.0f}%); 3+ bps with day t 2+: {len(strong)}')
if hm: print(f'  holdout result in the chosen direction: median {hm[len(hm)//2]:+.2f} bps; quarter below {hm[len(hm)//4]:+.2f}; quarter above {hm[3*len(hm)//4]:+.2f}; best {hm[-1]:+.2f}')
tm = sorted(abs(a.s / a.n) for c, a, d, h in enough)
print(f'  the same cells in training: median {tm[len(tm)//2]:.2f} bps')
nm = lambda c: f'{c[0]:2d}m ' + c[1] + ': ' + ' | '.join(str(x) for x in c[2:])
strong.sort(key=lambda r: -r[3].t())
print('\nCells that held up (3+ bps in the chosen direction, day t 2+), strongest first:')
print(f'{"hold, family: cell":86s} {"dir":>6s} {"train n":>7s} {"train":>6s} | {"hold n":>6s} {"hold":>6s} {"t":>5s} {"days":>4s}')
out_rows = []
for c, a, d, h in strong[:40]:
    print(f'{nm(c)[:86]:86s} {"follow" if d>0 else "fade":>6s} {a.n:7d} {abs(a.s/a.n):6.2f} | {h.n:6d} {h.s/h.n:+6.2f} {h.t():+5.1f} {len(h.days):4d}')
    m = sorted(mae.get(c, []))
    out_rows.append({'cell': list(c), 'dir': d, 'train_n': a.n, 'train_bps': abs(a.s / a.n), 'hold_n': h.n, 'hold_bps': h.s / h.n, 'hold_t': h.t(), 'hold_days': len(h.days), 'mae_p01': m[len(m) // 100] if m else None})
json.dump(out_rows, open(ROOT + 'chartfix/mix_strong.json', 'w'), indent=1)
print('\nWorst of the chosen on the holdout:')
for c, a, d, h in sorted(enough, key=lambda r: r[3].s / r[3].n)[:5]:
    print(f'{nm(c)[:86]:86s} {"follow" if d>0 else "fade":>6s} {a.n:7d} {abs(a.s/a.n):6.2f} | {h.n:6d} {h.s/h.n:+6.2f} {h.t():+5.1f}')
