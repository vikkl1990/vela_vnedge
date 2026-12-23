import math
import unittest
from meme_quant import conformal, payoff, rows, sequential, stress_move, tail


class TestResearch(unittest.TestCase):
    def test_fees_in_outcomes_and_small_cells(self):
        self.assertEqual(payoff([]), {})
        self.assertNotIn("halfKelly", payoff([2, 1]))
        r = payoff([1, -2, -2])
        self.assertAlmostEqual(r["breakEvenPct"], 200/3)
        self.assertEqual(r["posteriorPct"], 40)
        self.assertEqual(r["halfKelly"], 0)
        self.assertLess(r["estimatedEV"], 0)
        self.assertNotIn("shape", tail([-i for i in range(1, 76)]))

    def test_no_leakage_from_overlapping_trades(self):
        xs = [dict(start=0,end=i+1,risk=1,net=(-1)**i) for i in range(30)]
        self.assertEqual(conformal(xs)["bandN"],0)
        self.assertEqual(sequential(xs)["sequentialN"],0)
        xs.append(dict(start=31,end=32,risk=1,net=2))
        self.assertEqual(conformal(xs),dict(bandN=1,bandHitPct=0))
        seq = sequential(xs)
        self.assertEqual(seq["sequentialN"],1)
        self.assertAlmostEqual(seq["logLR"],math.log(1.1))

    def test_all_cells_and_no_fake_volatility(self):
        self.assertEqual(len(list(rows({"fills":[],"signals":[], "account":{"net":0,"closed":0}}))),40)
        self.assertIsNone(stress_move([1]*24,"long",100))
        for side in ["long","short"]:
            self.assertGreater(stress_move([1,1.01]*12,side,100),0)


if __name__ == "__main__":
    unittest.main()
