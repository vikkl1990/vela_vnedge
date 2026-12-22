import unittest
from copy import deepcopy
from math import nan
from .isotonic import isotonic
from .neighbors import knn
from .policy import HOUR, STEP, heads, market_model, market_samples, predict


def candles():
    return [dict(at=i*STEP, mid=100+i%7, vol=.01, efficiency=.05,
                 features=[i%11, .2, -.1, .01, .0001, 0, .0002, i%7])
            for i in range(1620)]


class CalibrationTests(unittest.TestCase):
    def test_standardized_votes_and_ties(self):
        rows = [((0, 1, 0), i < 160) for i in range(251)]
        self.assertAlmostEqual(knn(rows)((1, 1, 2)), .64)
        self.assertRaises(ValueError, knn, rows[:249])
        self.assertRaises(ValueError, knn(rows), (nan, 2, 3))
        self.assertRaises(ValueError, knn, [((0, 0, 1), 2)], 1)

    def test_pooled_equal_and_decreasing_blocks(self):
        rows = [(p, int(i < n)) for p, n in ((.64, 62), (.66, 54)) for i in range(100)]
        calibrated = isotonic(rows)
        for q in [0, .64, .65, .66, 1]:
            self.assertAlmostEqual(calibrated(q), .58)
        self.assertRaises(ValueError, isotonic, [])
        self.assertRaises(ValueError, isotonic, [(.2, 2)])

    def test_horizon_does_not_bridge_missing_observation(self):
        rows = candles()[:5]
        del rows[2]
        self.assertEqual(list(market_samples(rows, 1)), [])

    def test_later_labels_cannot_change_calibration(self):
        rows, fold = candles(), 6*HOUR
        samples = list(market_samples(rows, 3))
        f = market_model(samples, fold)
        a = f(rows[1150])
        g = market_model([(x, 1-y if t>=fold else y, t) for x, y, t in samples], fold)
        self.assertEqual(a, g(rows[1150]))
        self.assertLess(a['fitEnd'], a['calStart'])
        self.assertLess(a['calEnd'], fold)
        self.assertRaises(AssertionError, f, rows[500])

    def test_fee_once_and_no_unobserved_path_labels(self):
        q = dict(fold=100, aligned=.55, policy='a', tf='1m', scanner='s', side='long',
                 regime='trend', notional=250, stop=.001)
        past = [dict(q, label=dict(exit=98, tp=0, gross=.002, fee=.00059,
                                   path=dict(peak=.3, reverse=1))) for _ in range(12)]
        pred = heads(q, past, .5)
        self.assertAlmostEqual(pred['netUSD'], 250*(.002-.00059))
        self.assertEqual(pred['pReverse'], 1)
        for v in past[:5]:
            v['label']['path'] = None
        self.assertIsNone(heads(q, past, .5))
        past[2]['label']['exit'] = 100
        self.assertRaises(AssertionError, heads, q, past, .5)

    def test_unfinished_and_test_outcomes_do_not_change_predictions(self):
        prices, split = candles(), 8*HOUR
        entries = [dict(id=i, at=6*HOUR+1000+i*STEP, valid=True, stop=.003, tf='1m',
                        side='short', policy='s', scanner='a', notional=250,
                        label=dict(exit=7*HOUR, tp=i%2, gross=.001, fee=.00059,
                                   path=dict(peak=.3, reverse=i%2))) for i in range(16)]
        entries[-2]['label']['exit'] = split
        entries[-1].update(at=split+1000, label=None)
        data = dict(start=0, end=9*HOUR, digest='x', rows=entries)
        before = predict(data, prices, split)
        new = deepcopy(data)
        new['rows'][-2]['label']['gross'] = 90
        new['rows'][-1]['label'] = dict(gross=-900, exit=split+5000)
        self.assertEqual(before, predict(new, prices, split))
        x = before['forecasts'][-1]
        self.assertEqual(x['priorN'], 14)
        self.assertEqual(x['status'], 'scored')
        self.assertEqual(x['aligned'], 1-x['calibratedUp'])
        self.assertLess(x['marketAt'], x['at'])
