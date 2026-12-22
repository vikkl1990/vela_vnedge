import math
import unittest
from .roll_spread import roll_spread
from .theil_sen import theil_sen
from .queue_imbalance import queue_imbalance
from .logistic import fit, sigmoid
from .expected_value import expected_value
from .adaptive_threshold import adaptive_threshold
from .parkinson import parkinson
from .expected_shortfall import expected_shortfall
from .fractional_kelly import fractional_kelly
from .z_score import z_score
from .walk_forward import walk, HOUR, STEP


class ModelTests(unittest.TestCase):
    def test_roll(self):
        self.assertIsNone(roll_spread([1, 2, 4, 7]))
        self.assertAlmostEqual(roll_spread([1, 2, 1, 2, 1]), 2 * math.sqrt(4 / 3))

    def test_slope(self):
        self.assertEqual(theil_sen(range(6), [1, 2, 3, 4, 5, 1000]), 1)
        self.assertIsNone(theil_sen([2, 2], [5, 9]))

    def test_score(self):
        self.assertIsNone(z_score(3, [2, 2]))
        self.assertEqual(z_score(4, [1, 3]), 2)

    def test_imbalance(self):
        self.assertAlmostEqual(queue_imbalance(11, 26), -15 / 37)
        self.assertIsNone(queue_imbalance(0, 0))

    def test_logit(self):
        self.assertAlmostEqual(sigmoid(-1000), 0)
        f = fit([[-1], [0], [1], [2]], [0, 0, 1, 1])
        self.assertLess(f([-1]), f([1]))

    def test_ev(self):
        self.assertAlmostEqual(expected_value(.55, 1, 1, .2), -.1)

    def test_adaptive(self):
        self.assertGreater(adaptive_threshold(.5, 1), .5)
        self.assertLess(adaptive_threshold(.5, 0), .5)

    def test_range(self):
        self.assertAlmostEqual(parkinson([(2, 1)]), math.log(2)/4)
        self.assertRaises(ValueError, parkinson, [(1, 2)])

    def test_kelly(self):
        self.assertEqual(fractional_kelly(.01, .02), .25)
        self.assertEqual(fractional_kelly(-.01, .02), 0)
        self.assertRaises(ValueError, fractional_kelly, .01, 0)

    def test_es(self):
        self.assertEqual(expected_shortfall(range(1, 10001)), 9875.5)

    def test_future_returns_cannot_change_earlier_forecasts(self):
        rows = [dict(at=i*STEP, mid=100+i%2, vol=.001, efficiency=.1,
                     features=[0,0,0,0,0,0,.0001,0]) for i in range(1080)]
        a = list(walk(rows, .00059, 5*HOUR))
        rows[-1]['mid'] = 1e8
        b = list(walk(rows, .00059, 5*HOUR))
        self.assertEqual(a, b)
        self.assertTrue(a and all(r['trainEnd'] < r['fold'] <= r['at'] for r in a))
