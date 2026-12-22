"""Walk-forward ETH decision forecasts. No order, database or network access."""
from bisect import bisect_left
from collections import defaultdict
from math import exp, log, tanh
from pathlib import Path
from statistics import fmean, pvariance
import json
import sys

from .walk_forward import observations, STEP, HOUR
from .neighbors import knn
from .logistic import fit
from .isotonic import isotonic
from .expected_value import expected_value
from .adaptive_threshold import adaptive_threshold
from .fractional_kelly import fractional_kelly
from .expected_shortfall import expected_shortfall

CAL = 360
K = 250


def triple(row):
    z, imbalance, *_, momentum = row['features']
    return z, momentum, imbalance


def market_samples(rows, minutes):
    # A missing sample breaks the path. A flat return is neither Up nor Down.
    steps = minutes * 60000 // STEP
    for a, b in zip(rows, rows[steps:]):
        if b['at'] - a['at'] == steps * STEP and a['mid'] != b['mid']:
            yield a, int(b['mid'] > a['mid']), b['at']


def market_model(samples, boundary):
    past = [v for v in samples if v[0]['at'] >= boundary - 12*HOUR and v[2] < boundary]
    if len(past) < CAL + K:
        return
    cal = past[-CAL:]
    train = [(r, y, end) for r, y, end in past[:-CAL] if end < cal[0][0]['at']]
    if len(train) < K or any(len({y for _, y, _ in part}) < 2 for part in (train, cal)):
        return
    vote = knn([(triple(r), y) for r, y, _ in train], K)
    regression = fit([r['features'] for r, _, _ in train], [y for _, y, _ in train])
    def raw(r):
        return vote(triple(r)), regression(r['features'])
    calibrate = isotonic((fmean(raw(r)), y) for r, y, _ in cal)
    high = sorted(r['vol'] for r, _, _ in train)[len(train)*3//4]

    def predict(r):
        assert train[-1][2] < cal[0][0]['at'] < cal[-1][2] < boundary <= r['at']
        a, b = raw(r)
        regime = ('volatile' if r['vol'] >= high else
                  'trend' if r['efficiency'] >= .35 else 'sideways')
        return dict(fitN=len(train), fitEnd=train[-1][2], calN=len(cal),
                    calStart=cal[0][0]['at'], calEnd=cal[-1][2], regime=regime,
                    marketAt=r['at'], knnUp=a, logisticUp=b, calibratedUp=calibrate((a+b)/2))
    return predict


def neighbors_weight(q, x):
    # Diagnostic partial pooling. The release assessment always uses exact
    # scanner, direction, frame, source and policy. No borrowed review samples.
    distance = (4*abs(q['aligned']-x['aligned']) + abs(log(q['stop']/x['stop']))
                + .5*abs(log(int(q['tf'][:-1])/int(x['tf'][:-1])))
                + .5*(q['side'] != x['side']) + .5*(q['regime'] != x['regime']))
    exact = q['policy'] == x['policy'] and q['side'] == x['side']
    return exp(-distance) * (4 if exact else 2 if q['scanner'] == x['scanner'] else 1)


def heads(query, past, threshold):
    assert all(x['label']['exit'] < query['fold'] for x in past)
    pairs = [(neighbors_weight(query, x), x['label']) for x in past]
    paths = [(w, v['path']) for w, v in pairs if v['path'] is not None]
    if len(pairs) < 12 or len(paths) < 8:
        return
    def mean(rows, fn):
        return sum(w*fn(v) for w, v in rows)/sum(w for w, _ in rows) if rows else 0.

    tp = mean(pairs, lambda v: v['tp'])
    reversal = mean(paths, lambda v: v['reverse'])
    peak = mean(paths, lambda v: v['peak'])
    # Gross returns include settled funding. Fees include the observed waiver
    # and maker/taker mix. Never subtract costs from an already net return.
    wins = [(w, v) for w, v in pairs if v['gross'] > 0]
    rest = [(w, v) for w, v in pairs if v['gross'] <= 0]
    p = mean(pairs, lambda v: int(v['gross'] > 0))
    ev = expected_value(p, mean(wins, lambda v: v['gross']), mean(rest, lambda v: -v['gross']),
                        mean(pairs, lambda v: v['fee']))
    returns = [v['gross'] - v['fee'] for _, v in pairs]
    es = max(0, expected_shortfall([-r for r in returns]))
    var = pvariance(returns)
    kelly = fractional_kelly(ev, var) if var > 0 else 0
    score = (.30*query['aligned'] + .20*tp + .15*(1-reversal)
             + .10*min(1, peak) + .20*(.5+.5*tanh(ev/max(es, 1e-9))) + .05*kelly)
    return dict(pTP=tp, pReverse=reversal, peakR=peak, netUSD=ev*query['notional'],
                tailUSD=es*query['notional'], kelly=kelly, priority=score,
                threshold=threshold, preferred=score >= threshold, priorN=len(pairs),
                pathN=len(paths), exactN=sum(x['policy'] == query['policy'] and
                x['side'] == query['side'] for x in past),
                lastExit=max(v['exit'] for _, v in pairs))


def predict(inputs, rows, split):
    assert inputs['start'] < split < inputs['end']
    stamps = [r['at'] for r in rows]
    assert stamps and all(b-a >= STEP for a, b in zip(stamps, stamps[1:]))
    history, result = [], []
    thresholds = defaultdict(lambda: .5)
    batches = defaultdict(list)
    for job in inputs['rows']:
        fold = split if job['at'] >= split else job['at']//(2*HOUR)*(2*HOUR)
        batches[fold].append(job)
    samples = {tf: list(market_samples(rows, int(tf[:-1])))
               for tf in {j['tf'] for j in inputs['rows']}}
    for fold, jobs in sorted(batches.items()):
        # The retained evaluation interval is scored by one frozen model.
        # Adaptation uses earlier decisions only and stops at the split.
        past = [x for x in history if x['label'] and x['label']['exit'] < fold]
        predictors = {}
        for job in sorted(jobs, key=lambda j: (j['at'], j['id'])):
            at, tf, side = job['at'], job['tf'], job['side']
            out = dict(id=job['id'], at=at, fold=fold, phase='test' if fold==split else 'walk')
            result.append(out)
            if not job['valid']:
                out['status'] = 'quote or geometry'
                continue
            i = bisect_left(stamps, at)-1
            if i < 0 or stamps[i] < fold or at-stamps[i] > STEP:
                out['status'] = 'no timely features'
                continue
            if tf not in predictors:
                predictors[tf] = market_model(samples[tf], fold)
            model = predictors[tf]
            if not model:
                out['status'] = 'market warmup'
                continue
            out.update(model(rows[i]))
            out['aligned'] = out['calibratedUp'] if side=='long' else 1-out['calibratedUp']
            query = {**job, **out}
            label = query.pop('label')
            history.append(dict(query, label=label))
            key = tf, side
            pred = heads(query, past, thresholds[key])
            if not pred:
                out['status'] = 'trade warmup'
                continue
            out.update(pred, status='scored')
            if fold < split:
                thresholds[key] = adaptive_threshold(thresholds[key], float(pred['preferred']))
    return dict(digest=inputs['digest'], split=split, forecasts=result)


if __name__ == '__main__':
    directory = Path(sys.argv[1])
    data = json.loads((directory/'decisions.json').read_text())
    prices = list(observations(directory/'events.gz'))
    predictions = predict(data, prices, int(sys.argv[2]))
    (directory/'forecasts.json').write_text(json.dumps(predictions, allow_nan=False))
    print(len(prices), 'market observations,', len(predictions['forecasts']), 'signals')
