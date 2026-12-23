import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from .monitor import Monitor, Window


class Monitoring(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "paper.db"
        self.dest = self.path.with_name("derived.db")
        self.source = sqlite3.connect(self.path, isolation_level=None)
        self.addCleanup(self.source.close)
        self.source.executescript("""create table signals(data text);create table receipts(data text, depth text);
            create table account(id integer, state text);insert into account values(1,'{"start":1}');""")
        self.add(1, 1)

    def add(self, i, at):
        s = {
            "id": str(i),
            "at": at,
            "symbol": "DOGEUSD",
            "tf": "3m",
            "scanner": "Momentum",
            "side": "long",
            "trigger": {"stop": 98},
            "reading": {"price": 101, "spark": [101, 100] * 12},
        }
        self.source.execute("insert into signals values(?)", (json.dumps(s),))

    def monitor(self):
        m = Monitor(self.path, self.dest)
        self.addCleanup(m.db.close)
        self.addCleanup(m.source.close)
        return m

    def test_scope_restart_and_disconnect(self):
        m = self.monitor()
        with self.assertRaises(sqlite3.OperationalError):
            m.source.execute("delete from signals")
        tick = {"type": "tick", "connected": True, "source": 1, "at": 300, "events": []}
        m.tick({"type": "start", "symbols": ["DOGEUSD"], "at": 100, "sessions": 1})
        self.assertEqual(m.tick(tick)["seen"], 0)
        self.add(2, 250)
        self.assertEqual(m.tick(tick)["seen"], 1)
        self.assertEqual(m.tick(tick)["rows"][0]["reason"], "variance ratio")
        self.add(3, 320)
        m.tick({"type": "gap", "at": 315})
        result = m.tick(dict(tick, at=330, connected=False))
        self.assertEqual(result["seen"], 2)
        self.assertFalse(result["connected"])
        self.assertEqual(result["rows"][0]["reason"], "feed gap")
        reboot = self.monitor()
        self.assertEqual(
            reboot.tick(dict(tick, at=350, connected=False))["rows"], result["rows"]
        )
        self.assertEqual(
            self.source.execute("select count(*) from signals").fetchone()[0], 3
        )
        with self.assertRaises(ValueError):
            reboot.tick(dict(tick, source=2))

    def test_isolated_window(self):
        w = Window(0, ["DOGEUSD"])
        message = {
            "sy": "DOGEUSD",
            "type": "trades",
            "r": "t",
            "p": 100,
            "s": 1,
            "t": 500000,
        }
        w.batch(600, [(500, message)])
        self.assertEqual(w.prints, 1)
        w.batch(340000, [])
        self.assertFalse(w.trades["DOGEUSD"])
        self.assertIsNone(w.estimate("ETHUSD", 300000, 1))
        with self.assertRaises(ValueError):
            w.batch(341000, [(100, message)])
