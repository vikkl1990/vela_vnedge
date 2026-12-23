import gzip
import json
import math
import random
import tempfile
import unittest
from collections import Counter
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

from . import models as m
from .flow import Tape
from .policy import State, assess, fit
from .replay import (
    DAY,
    NORMAL,
    SHOCK,
    STRESS,
    Market,
    Ticket,
    portfolio,
    trade,
)
from .study import interval, stats


class Math(unittest.TestCase):
    def test_price_and_size(self):
        self.assertEqual(m.gbm(10, 0.02, 0.5, 0, 1), 10)
        self.assertAlmostEqual(m.gbm(10, 0.02, 0.2, 1, 0), 10)
        self.assertAlmostEqual(m.kelly(0.562, 1), 0.062)
        self.assertEqual(m.kelly(0.2, 1), 0)
        self.assertAlmostEqual(
            m.beta_binomial(18, 29, 0.558 * 101, 0.442 * 101), 0.572, places=3
        )
        self.assertRaises(ValueError, m.beta_binomial, 2, 1)

    def test_count_distribution(self):
        self.assertAlmostEqual(sum(m.skellam(k, 2, 4) for k in range(-50, 51)), 1)
        self.assertAlmostEqual(m.skellam(3, 4, 0), m.poisson(3, 4))
        self.assertEqual(m.skellam(0, 0, 0), 1)
        self.assertAlmostEqual(m.skellam(2, 22, 18), m.skellam(-2, 18, 22))
        self.assertIsNone(m.flow_risk([(1, 0)] * 30, 1))
        a = m.flow_risk([(2, 1)] * 20, 1)
        b = m.flow_risk([(2, 1)] * 20, -1)
        self.assertLess(a["adverse"], b["adverse"])
        self.assertAlmostEqual(a["adverse"] + b["adverse"] + a["tie"], 1)

    def test_adverse_selection(self):
        self.assertIsNone(m.glosten_milgrom([(1, 1, 2)] * 10, 1))
        labels = [(1, 100, 101), (-1, 100, 99)] * 5
        gm = m.glosten_milgrom(labels, 10)
        self.assertAlmostEqual(gm["ask"], 10.1)
        self.assertAlmostEqual(gm["bid"], 9.9)

    def test_tail_fit(self):
        self.assertIsNone(m.evt(range(100)))
        rng = random.Random(1)
        tail = m.evt([rng.expovariate(1) for _ in range(50000)])
        self.assertAlmostEqual(tail["var"], math.log(1000), delta=0.35)
        self.assertAlmostEqual(tail["es"], math.log(1000) + 1, delta=0.5)

    def test_sequential_and_regime(self):
        self.assertEqual(m.sprt([True] * 100, 0.4, 0.6)["decision"], "upper")
        self.assertEqual(m.sprt([False] * 100, 0.4, 0.6)["decision"], "lower")
        r = [0.001, -0.001] * 12
        self.assertFalse(m.cusum(r))
        self.assertTrue(m.cusum(r + [0.04]))
        self.assertAlmostEqual(m.variance_ratio(r), 0)
        self.assertIsNone(m.variance_ratio([0] * 12))
        self.assertIsNone(m.conformal([1] * 18, 1, 1))
        self.assertEqual(m.conformal(list(range(1, 20)), 4, 2), (-32, 40))

    def test_evidence_boundaries(self):
        xs = [
            SimpleNamespace(at=2 * i, exit=2 * i + 1, net=2 if i % 2 else -1, risk=1)
            for i in range(60)
        ]
        expected = fit(xs, 120)
        xs.append(SimpleNamespace(at=1, exit=120, net=5000, risk=1))
        self.assertEqual(fit(xs, 120), expected)
        self.assertAlmostEqual(expected["p"], 0.5)
        self.assertEqual(expected["calibration"], 30)
        xs[31].at = 57
        self.assertEqual(fit(xs, 120)["calibration"], 29)

    def test_unobserved_flow_is_never_approval(self):
        market = State(1.5, False, 0.001)
        model = {
            "halfKelly": 0.03,
            "forecast": 0.03,
            "band": (-1, 1),
            "tail": {"es": 2},
            "evidence": {"decision": "upper"},
        }
        self.assertEqual(assess("Momentum", market, model, 0.01), "missing flow")
        flow = {"counts": {"dispersion": 1, "adverse": 0.4}, "gm": {"spreadBp": 1}}
        self.assertEqual(
            assess("Momentum", market, model, 0.01, flow), "eligible for review"
        )
        flow["counts"]["dispersion"] = 2.5
        self.assertEqual(assess("Momentum", market, model, 0.01, flow), "overdispersed")


class Evidence(unittest.TestCase):
    def test_no_future_quote_leakage(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "t.gz"
            with gzip.open(path, "wt") as handle:

                def add(row):
                    handle.write(json.dumps(row) + "\n")

                add({"started": 0, "symbols": ["X"]})
                for at in range(0, 80000, 500):
                    add(
                        {
                            "at": at,
                            "msg": {
                                "sy": "X",
                                "lts": at * 1000,
                                "type": "ob_l1",
                                "bp": 99,
                                "ap": 101 if at <= 70000 else 150,
                            },
                        }
                    )
                    if at % 5000 == 0:
                        for role in ("t", "m"):
                            add(
                                {
                                    "at": at + 50,
                                    "msg": {
                                        "type": "trades",
                                        "sy": "X",
                                        "t": (at + 50) * 1000,
                                        "p": 100,
                                        "s": 1,
                                        "r": role,
                                    },
                                }
                            )
                add({"ended": 80000})
            tape = Tape(path)
            result = tape.estimate("X", 70000, 1)
            self.assertEqual(result["gm"]["ask"], 100)
            self.assertEqual(result["trades"], 28)
            self.assertEqual(result["labels"], 26)
            self.assertGreater(tape.estimate("X", 75000, 1)["gm"]["ask"], 100)
            self.assertIsNone(tape.estimate("X", 81000, 1))

    def test_slippage_latency_stop_priority_and_waiver(self):
        bars = {i: (100, 101, 99, 100, 1000) for i in range(0, 1200, 60)}
        bars[60] = (100, 105, 97, 101, 200)
        bars[180] = (99, 102, 98, 100, 100)
        market = Market(1, 0.01, 0.001, 0.01, bars)
        args = (market, "X", ("Momentum", "long", "1m"), 0, 98, [100] * 24)
        t = trade(*args, NORMAL, 1200, Counter())
        self.assertEqual((t.enter, t.exit, t.reason), (60, 180, "Stop"))
        self.assertAlmostEqual(t.net, (98.98 - 100.02) * 3 - t.fee)
        bars[0] = (100, 101, 99, 100, 1)
        self.assertIsNone(trade(*args, NORMAL, 1200, Counter()))
        bars[0] = (100, 101, 99, 100, 100)
        bars[180] = (100, 101, 99, 100, 100)
        self.assertLess(
            trade(*args, SHOCK, 1200, Counter()).net,
            trade(*args, STRESS, 1200, Counter()).net,
        )

    def test_portfolio_and_occupied_symbol(self):
        row = Ticket(
            "X",
            ("Momentum", "long", "1m"),
            1,
            61,
            221,
            50,
            1,
            0.15,
            -1.1,
            "Stop",
            None,
            2,
            0.01,
            1.3,
        )
        gap = replace(row, at=200, enter=260, exit=270)
        other = replace(gap, symbol="Y")
        actual, blocked = portfolio([row, other, gap], {}, 0, DAY, "scanner")
        self.assertEqual(actual, [row, other])
        self.assertEqual(blocked["occupied at signal"], 1)
        self.assertFalse(portfolio([row], {}, 0, DAY, "scanner", 699)[0])
        self.assertFalse(
            portfolio([replace(row, planned=10.01)], {}, 0, DAY, "scanner")[0]
        )
        self.assertEqual(
            len(
                portfolio(
                    [replace(row, symbol=str(i)) for i in range(11)],
                    {},
                    0,
                    DAY,
                    "scanner",
                )[0]
            ),
            10,
        )
        self.assertEqual(
            len(
                portfolio(
                    [replace(row, symbol=str(i), planned=9.8) for i in range(7)],
                    {},
                    0,
                    DAY,
                    "scanner",
                )[0]
            ),
            5,
        )
        totals = stats(actual, 0, 2 * DAY)
        self.assertAlmostEqual(totals["net"], -2.2)
        self.assertAlmostEqual(totals["ddPct"], 0.22)
        self.assertEqual(interval([1] * 10), [10, 10])


if __name__ == "__main__":
    unittest.main()
