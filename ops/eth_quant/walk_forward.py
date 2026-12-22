"""Causal ETH forecasts for the receipt-time allocation replay. Python 3.10+."""
import csv
import gzip
import json
from collections import deque
from math import ceil, sqrt
from pathlib import Path
from statistics import fmean, pvariance
import sys

from .roll_spread import roll_spread
from .theil_sen import theil_sen
from .z_score import z_score
from .queue_imbalance import queue_imbalance
from .logistic import fit
from .expected_value import expected_value
from .adaptive_threshold import adaptive_threshold
from .parkinson import parkinson
from .fractional_kelly import fractional_kelly
from .expected_shortfall import expected_shortfall

STEP = 20000
HOUR = 3600000


def features(event, mids, trades, history):
    b, a = event['book']['bids'][0], event['book']['asks'][0]
    mid = (b['price'] + a['price']) / 2
    side = queue_imbalance(b['size'], a['size'])
    ranges = [(r[1], r[2]) for r in history]
    closes = [r[0] for r in history]
    slope = theil_sen(range(15), closes[-15:]) / mid
    z = z_score(mid, closes[-30:]) or 0.
    roll = roll_spread([p for _, p in trades])
    vol = sqrt(parkinson(ranges[-15:]))
    distance = sum(abs(x - y) for x, y in zip(closes[:-1], closes[1:]))
    efficiency = abs(closes[-1] - closes[0]) / distance if distance else 0
    spread = (a['price'] - b['price']) / mid
    return dict(at=event['at'], mid=mid, vol=vol, efficiency=efficiency,
                features=[z, side, slope, vol, (roll / mid if roll is not None else 0),
                          int(roll is None), spread, mid / mids[0] - 1])


def observations(path):
    with gzip.open(path, 'rt') as src:
        header = json.loads(next(src))
        assert header['kind'] == 'start'
        prices, trades, history = deque(maxlen=60), deque(maxlen=128), deque(maxlen=30)
        last = 0
        end = None
        for line in src:
            e = json.loads(line)
            at = e['at']
            if e['kind'] == 'end':
                end = at
                break
            if e['kind'] == 'trade':
                trades.append((at, e['trade']['price']))
                continue
            if e['kind'] == 'gap' or at - last > 3000:
                prices.clear()
                trades.clear()
                last = 0
                if e['kind'] == 'gap':
                    continue
            if e['kind'] != 'book':
                continue
            book = e['book']
            if not at - 1000 <= book['exchangeAt'] <= book['receivedAt'] <= at:
                continue
            a, b = book['asks'][0], book['bids'][0]
            if not a['price'] > b['price'] > 0 or min(a['size'], b['size']) <= 0:
                continue
            mid = (a['price'] + b['price']) / 2
            prices.append(mid)
            last = at
            while trades and trades[0][0] < at - 300000:
                trades.popleft()
            if at % 60000 == 0 and len(prices) == 60:
                if history and history[-1][3] != at - 60000:
                    history.clear()
                history.append((mid, max(prices), min(prices), at))
            if at % STEP == 0 and len(prices) == 60 and len(history) == 30 and at - history[-1][3] < 60000:
                yield features(e, prices, trades, history)
        if end is None:
            raise ValueError("Unsealed depth stream")


def walk(rows, fee, split):
    # Every two hours refit on completed 20-second targets from the preceding 12 hours.
    # Targets crossing the fit boundary are purged. No test normalization.
    pairs = [(r, s['mid'] / r['mid'] - 1) for r, s in zip(rows, rows[1:])
             if s['at'] - r['at'] == STEP]
    first = rows[0]['at'] + 4 * HOUR
    boundaries = sorted(set(range(first, rows[-1]['at'] + 2 * HOUR, 2 * HOUR)) | {split})
    for start, stop in zip(boundaries, boundaries[1:]):
        train = [(r, ret) for r, ret in pairs if start - 12 * HOUR <= r['at'] and r['at'] + STEP < start]
        if len(train) < 180:
            continue
        returns = [t for _, t in train]
        predict = fit([r['features'] for r, _ in train], [int(t > 0) for t in returns])
        win = fmean(t for t in returns if t > 0)
        loss = -fmean(t for t in returns if t <= 0)
        high = sorted(r['vol'] for r, _ in train)[int(len(train) * .75)]
        variance = pvariance(returns)
        tau = .5
        for row in rows:
            at = row['at']
            if not start <= at < stop:
                continue
            prob = predict(row['features'])
            cost = fee + row['features'][6]
            ev = expected_value(prob, win, loss, cost)
            kelly = fractional_kelly(ev, variance)
            es = expected_shortfall([-t + cost for t in returns])
            regime = ('high-volatility' if row['vol'] >= high else
                      'trend' if row['efficiency'] >= .35 else 'sideways')
            # Ranking is a research diagnostic. No Kelly leverage or threshold can bypass Paper sizing.
            accepted = prob >= tau
            yield dict(at=at, fold=start, trainEnd=train[-1][0]['at'] + STEP,
                       training=len(train), regime=regime, probability=prob,
                       threshold=tau, accepted=accepted, ev=ev, es=es, kelly=kelly,
                       z=row['features'][0], imbalance=row['features'][1], slope=row['features'][2],
                       volatility=row['vol'], roll=None if row['features'][5] else row['features'][4]*row['mid'])
            tau = adaptive_threshold(tau, float(accepted))


def report(rows, scores, path):
    mids = {r['at']: r['mid'] for r in rows}
    by = {}
    for s in scores:
        t = s['at']
        assert s['trainEnd'] < s['fold'] <= t
        if t + STEP not in mids:
            continue
        y = int(mids[t + STEP] > mids[t])
        for group in (s['regime'], 'all'):
            by.setdefault((s['fold'], group), []).append((s, y))
    with path.open('w', newline='') as file:
        w = csv.writer(file)
        w.writerow(['foldUTCms', 'regime', 'training', 'scored', 'selected', 'upRate', 'brier', 'accuracy', 'positiveEV', 'rollAvailable'])
        for (fold, regime), a in sorted(by.items()):
            w.writerow([fold, regime, a[0][0]['training'], len(a), sum(r['accepted'] for r, _ in a),
                        fmean(y for _, y in a), fmean((r['probability'] - y)**2 for r, y in a),
                        fmean((r['probability'] >= .5) == y for r, y in a),
                        sum(r['ev'] > 0 for r, _ in a), sum(r['roll'] is not None for r, _ in a)])


if __name__ == '__main__':
    directory, output, split = Path(sys.argv[1]), Path(sys.argv[2]), int(sys.argv[3])
    with gzip.open(directory/'supplement.gz') as f:
        policies = json.load(f)
    rates = set()
    for p in policies['policies']:
        cfg = json.loads(p['snapshot'])['paper']
        offer = cfg.get('scalperOffer', {})
        eligible = (offer.get('enabled') and 'ETHUSD' in offer.get('majors', []) and
                    'ETHUSD' not in offer.get('excluded', []) and offer['majorsMinutes'] >= 1 and
                    offer['verification']['effectiveFrom'] <= policies['start'])
        rates.add(cfg['feeRatePct'] / 100 * (1 + cfg.get('feeTaxPct', 0) / 100) * (1 if eligible else 2))
    if len(rates) != 1:
        raise ValueError("Inconsistent forecast fee schedules")
    rows = list(observations(directory/'events.gz'))
    scores = list(walk(rows, rates.pop(), split))
    assert scores and {r['regime'] for r in scores} == {'high-volatility','trend','sideways'}
    (directory/'scores.json').write_text(json.dumps(scores, allow_nan=False))
    report(rows, scores, output/'walk-forward.csv')
    print(len(rows), len(scores), len({r['fold'] for r in scores}), sum(r['ev'] > 0 for r in scores))
