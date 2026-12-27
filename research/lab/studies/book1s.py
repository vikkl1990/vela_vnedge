"""Does the order book say where price goes next? ETHUSD, one row a second from the engine's replay archive.

State each second: size resting at the best bid against the best ask (now, and averaged over 30 s), who has
been hitting (5 s and 30 s), what the mid just did, and the spread. Outcome: the mid's move over the next
5 s to 10 min, entered one second late. First two thirds of the days train; the last third is the holdout.
"""
import os
import csv, math, collections, itertools, sys, json
from array import array
ROOT = os.environ.get('LAB_STUDY_DATA', './').rstrip('/') + '/'
rows = {}
with open(ROOT + 'chartfix/eth_book_1s.csv') as f:
    for r in csv.reader(f):
        if not r[1] or not r[2] or not r[3] or not r[4]: continue
        rows[int(r[0])] = (float(r[1]), float(r[2]), float(r[3]), float(r[4]), float(r[5]), float(r[6]))
ts = sorted(rows); T0, T1 = ts[0], ts[-1]; N = T1 - T0 + 1
print(f'seconds with a quote: {len(ts):,} of {N:,} ({T0} to {T1}, {N/86400:.1f} days)')
MID = array('d', [0.0] * N); IMB = array('d', [0.0] * N); SPR = array('d', [0.0] * N); BV = array('d', [0.0] * N); SV = array('d', [0.0] * N); OK = bytearray(N)
last = None; age = 0
for i in range(N):
    r = rows.get(T0 + i)
    if r: last = r; age = 0
    else: age += 1
    if last is None or age > 10 or not (last[1] > last[0] > 0): continue  # stale or crossed: unusable
    bid, ask, bs, as_ = last[:4]
    MID[i] = (bid + ask) / 2; IMB[i] = (bs - as_) / (bs + as_) if bs + as_ > 0 else 0.0; SPR[i] = (ask - bid) / MID[i] * 1e4; OK[i] = 1
    if r: BV[i] = r[4]; SV[i] = r[5]
def pref(a):
    c = array('d', [0.0])
    for i in range(N): c.append(c[i] + a[i])
    return c
cI = pref(IMB); cB = pref(BV); cS = pref(SV); cO = pref(array('d', [float(x) for x in OK]))
w = lambda c, i, n: c[i + 1] - c[i + 1 - n]
sp = sorted(SPR[i] for i in range(0, N, 97) if OK[i]); tick = sp[len(sp) // 2]
print(f'median spread {tick:.2f} bps; 90th percentile {sp[int(len(sp)*.9)]:.2f} bps')

FEATS = ['book now', 'book 30 s', 'flow 5 s', 'flow 30 s', 'mid last 30 s', 'spread']
SIZES = [5, 5, 3, 5, 5, 2]
NAMES = [['ask heavy', 'ask leaning', 'even', 'bid leaning', 'bid heavy']] * 2 + [['selling', 'mixed', 'buying'], ['heavy selling', 'selling', 'mixed', 'buying', 'heavy buying'],
         ['fell 5+ bps', 'fell 1-5', 'flat', 'rose 1-5', 'rose 5+ bps'], ['one tick', 'wider']]
b5 = lambda x: 0 if x < -0.6 else 1 if x < -0.2 else 2 if x <= 0.2 else 3 if x <= 0.6 else 4
def state(i):
    f0 = b5(IMB[i]); f1 = b5(w(cI, i, 30) / 30)
    b = w(cB, i, 5); s = w(cS, i, 5); v = b + s; x = (b - s) / v if v > 0 else 0
    f2 = 0 if x < -0.3 else 2 if x > 0.3 else 1
    b = w(cB, i, 30); s = w(cS, i, 30); v = b + s; f3 = b5((b - s) / v if v > 0 else 0)
    r = (MID[i] / MID[i - 30] - 1) * 1e4
    f4 = 0 if r < -5 else 1 if r < -1 else 2 if r <= 1 else 3 if r <= 5 else 4
    f5 = 0 if SPR[i] <= tick * 1.5 else 1
    return ((((f0 * 5 + f1) * 3 + f2) * 5 + f3) * 5 + f4) * 2 + f5
def unpack(c):
    o = []
    for s in reversed(SIZES): o.append(c % s); c //= s
    return o[::-1]
HZ = (5, 30, 120, 600); HN = ['5 s', '30 s', '2 min', '10 min']
SPLIT = T0 + int(N * 2 / 3)
table = {}
for i in range(60, N - 602):
    if not OK[i] or not OK[i - 30] or not OK[i + 1] or w(cO, i, 30) < 30: continue
    e = MID[i + 1]
    c = state(i); t = T0 + i
    key = ((1 if t >= SPLIT else 0), t // 3600, c)
    row = table.get(key)
    if row is None: row = table[key] = [0, 0.0, 0.0, 0.0, 0.0]
    row[0] += 1
    for k, h in enumerate(HZ):
        if OK[i + 1 + h]: row[k + 1] += (MID[i + 1 + h] / e - 1) * 1e4
print(f'state table rows {len(table):,}; training to {SPLIT}', flush=True)
U = {}
def roll(part, feats):
    out = collections.defaultdict(dict)
    for (p, d, c), row in table.items():
        if p != part: continue
        u = U.get(c) or U.setdefault(c, unpack(c)); key = tuple(u[f] for f in feats)
        cur = out[key].get(d)
        if cur is None: out[key][d] = list(row)
        else:
            for k in range(5): cur[k] += row[k]
    return out
def stat(dm, k, sign=1):
    n = sum(r[0] for r in dm.values()); s = sum(r[k + 1] for r in dm.values()) * sign
    v = [r[k + 1] * sign for r in dm.values()]; m = sum(v) / len(v)
    sd = math.sqrt(sum((a - m) ** 2 for a in v) / max(1, len(v) - 1))
    return n, (s / n if n else 0), (m / (sd / math.sqrt(len(v))) if sd and len(v) >= 10 else 0)
print('\nOne feature at a time, training, the mid\'s move in bps (5 s / 30 s / 2 min / 10 min):')
for f in range(6):
    agg = roll(0, (f,))
    for key, dm in sorted(agg.items()):
        st = [stat(dm, k) for k in range(4)]
        print(f'  {FEATS[f]:14s} {NAMES[f][key[0]]:14s} n={st[0][0]:8,}  ' + '  '.join(f'{s[1]:+6.2f} (t {s[2]:+5.1f})' for s in st))
hours = sorted({d for (p, d, c) in table if p == 0}); mid = hours[len(hours) // 2]
subsets = [c for r in (1, 2, 3) for c in itertools.combinations(range(6), r)]
MIN_N, MIN_BPS, MIN_T = 2000, 1.5, 4.0
picked = []; tested = 0
for feats in subsets:
    for key, dm in roll(0, feats).items():
        if len(dm) < 24: continue
        for k in range(4):
            n, m, t = stat(dm, k)
            if n < MIN_N: continue
            tested += 1
            if abs(m) < MIN_BPS or abs(t) < MIN_T: continue
            sign = 1 if m > 0 else -1
            a = {d: r for d, r in dm.items() if d < mid}; b = {d: r for d, r in dm.items() if d >= mid}
            if not a or not b or stat(a, k, sign)[1] <= 0 or stat(b, k, sign)[1] <= 0: continue
            picked.append((feats, key, k, sign, n, abs(m), abs(t)))
print(f'\nstates with {MIN_N:,}+ seconds in 24+ hours, 4 holding times: {tested:,}; chosen in training ({MIN_BPS}+ bps, hour t {MIN_T}+, both halves): {len(picked)}; chance alone about {tested*0.00006:.1f}')
print(' by hold:', dict(collections.Counter(HN[p[2]] for p in picked)), '| buy', sum(1 for p in picked if p[3] > 0), 'sell', sum(1 for p in picked if p[3] < 0))
hc = {}; res = []
for feats, key, k, sign, n, m, t in picked:
    if feats not in hc: hc[feats] = roll(1, feats)
    dm = hc[feats].get(key)
    if not dm or len(dm) < 10: res.append((feats, key, k, sign, n, m, t, 0, 0.0, 0.0, 0)); continue
    hn, hm, ht = stat(dm, k, sign); res.append((feats, key, k, sign, n, m, t, hn, hm, ht, len(dm)))
ok = [r for r in res if r[7] >= 500]
hm = sorted(r[8] for r in ok)
strong = [r for r in ok if r[8] >= MIN_BPS and r[9] >= 2]
print(f'HOLDOUT: {len(ok)} of {len(res)} had 500+ seconds; positive {sum(1 for r in ok if r[8]>0)} ({sum(1 for r in ok if r[8]>0)/max(1,len(ok))*100:.0f}%); {MIN_BPS}+ bps with hour t 2+: {len(strong)}')
if hm: print(f'  holdout median {hm[len(hm)//2]:+.2f} bps (training median {sorted(r[5] for r in ok)[len(ok)//2]:.2f}); quarter below {hm[len(hm)//4]:+.2f}; quarter above {hm[3*len(hm)//4]:+.2f}')
lab = lambda f, k: '; '.join(f'{FEATS[a]}: {NAMES[a][b]}' for a, b in zip(f, k))
strong.sort(key=lambda r: -r[9])
print('Held up, strongest first:')
for feats, key, k, sign, n, m, t, hn, hmm, ht, hd in strong[:25]:
    print(f'  {"BUY " if sign>0 else "SELL"} {HN[k]:6s} | {lab(feats,key)[:100]:100s} | train n={n:7,} {m:5.2f} t{t:4.1f} | hold n={hn:7,} {hmm:+6.2f} t{ht:+4.1f} in {hd} hours')
json.dump([{'side': 'buy' if r[3] > 0 else 'sell', 'hold': HN[r[2]], 'state': lab(r[0], r[1]), 'feats': list(r[0]), 'key': list(r[1]), 'k': r[2], 'train_n': r[4], 'train_bps': r[5], 'hold_n': r[7], 'hold_bps': r[8], 'hold_t': r[9]} for r in strong], open(ROOT + 'chartfix/book1s_strong.json', 'w'), indent=1)
