"""Continuous Paper observer. Only public feed and read-only ledger inputs."""

import collections
import json
import os
import sqlite3
import sys
import time
from pathlib import Path
from types import SimpleNamespace

from .flow import Tape
from .policy import assess, fit, state


class Window(Tape):
    def __init__(self, start, symbols):
        self.start = self.end = start
        self.symbols = set(symbols)
        self.excluded = 0
        self.quotes = collections.defaultdict(list)
        self.trades = collections.defaultdict(list)
        self.total = 0
        self.prints = 0
        self.last = start

    def batch(self, now, events):
        for at, msg in events:
            if not self.last <= at <= now or msg.get("sy") not in self.symbols:
                raise ValueError("Invalid tape order")
            self.last = at
            before = self.excluded
            self.accept(at, msg)
            self.prints += int(before == self.excluded and msg["type"] == "trades")
            self.total += 1
        self.end = now
        # Preserve a full five minutes plus latency, enough for the current
        # scoring cycle. A burst above the memory cap forces a clean window.
        for table in (self.quotes, self.trades):
            for rows in table.values():
                if rows and rows[0][0] < now - 330000:
                    import bisect

                    del rows[: bisect.bisect_left(rows, (now - 325000,))]
        if (
            sum(map(len, self.quotes.values())) + sum(map(len, self.trades.values()))
            > 320000
        ):
            raise OverflowError("Market data capacity")


def observe(signal, history, window):
    at = signal["at"]
    sign = 1 if signal["side"] == "long" else -1
    reading = signal["reading"]
    risk = sign * (reading["price"] - signal["trigger"]["stop"]) / reading["price"]
    market = state(reading.get("spark"), sign)
    model = fit(history, at)
    flow = window.estimate(signal["symbol"], at, sign) if window else None
    counts = (flow or {}).get("counts")
    gm = (flow or {}).get("gm")
    missing = (
        not window or not window.start <= at <= window.end or window.end - at > 15000
    )
    reason = (
        "feed gap"
        if missing
        else assess(signal["scanner"], market, model, risk, flow)
        if risk > 0
        else "invalid direction"
    )
    return {
        "id": signal["id"],
        "at": at,
        "symbol": signal["symbol"],
        "tf": signal["tf"],
        "scanner": signal["scanner"],
        "side": signal["side"],
        "reason": reason,
        "flow": bool(counts and gm) and not missing,
        "vr": round(market.vr, 3) if market else None,
        "probability": model.get("p"),
        "edge": model.get("forecast"),
        "pressure": counts["adverse"] if counts and not missing else None,
        "spread": gm["spreadBp"] if gm and not missing else None,
    }


class Monitor:
    def __init__(self, source, dest):
        self.source = sqlite3.connect(
            Path(source).resolve().as_uri() + "?mode=ro",
            uri=True,
            timeout=0.25,
            isolation_level=None,
        )
        self.source.execute("PRAGMA query_only=ON")
        self.db = sqlite3.connect(dest)
        self.db.executescript("""
          PRAGMA journal_mode=WAL;
          PRAGMA synchronous=FULL;
          PRAGMA journal_size_limit=1048576;
          CREATE TABLE IF NOT EXISTS decisions(seq INTEGER PRIMARY KEY, payload TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS progress(account INTEGER PRIMARY KEY, seq INTEGER, since INTEGER, seen INTEGER, complete INTEGER);
        """)
        self.account = json.loads(
            self.source.execute("select state from account where id=1").fetchone()[0]
        )["start"]
        row = self.db.execute(
            "select seq,since,seen,complete from progress where account=?",
            (self.account,),
        ).fetchone()
        if not row:
            # Activation never scores old signals as if they had just fired.
            mark = self.source.execute(
                "select coalesce(max(rowid),0) from signals"
            ).fetchone()[0]
            row = (mark, int(time.time() * 1000), 0, 0)
            with self.db:
                self.db.execute("delete from decisions")
                self.db.execute(
                    "insert into progress values(?,?,?,?,?)", (self.account, *row)
                )
        self.seq, self.since, self.seen, self.complete = row
        self.history = collections.defaultdict(lambda: collections.deque(maxlen=2500))
        self.receipt = 0
        self.window = None
        self.sessions = 0

    def learn(self):
        while True:
            rows = self.source.execute(
                """select rowid,data,json_extract(depth,'$.position')
                         from receipts where rowid>? order by rowid limit 512""",
                (self.receipt,),
            ).fetchall()
            for seq, raw, praw in rows:
                x = json.loads(raw)
                if x["net"] is not None:
                    p = json.loads(praw)
                    risk = abs(p["entry"] - p["stop"]) * p["qty"] * p["asset"]["cv"]
                    self.history[(x["scanner"], x["tf"], x["side"])].append(
                        SimpleNamespace(
                            at=p["time"], exit=x["time"], net=x["net"], risk=risk
                        )
                    )
                self.receipt = seq
            if len(rows) < 512:
                break

    def update(self, now):
        rows = self.source.execute(
            "select rowid,data from signals where rowid>? order by rowid limit 256",
            (self.seq,),
        ).fetchall()
        if not rows:
            return
        self.learn()
        processed = []
        scores = 0
        for seq, raw in rows:
            s = json.loads(raw)
            if s["at"] >= now:
                break
            score = observe(
                s, self.history[(s["scanner"], s["tf"], s["side"])], self.window
            )
            scores += int(score["flow"])
            processed.append(
                (seq, json.dumps(score, allow_nan=False, separators=(",", ":")))
            )
        if not processed:
            return
        last = processed[-1][0]
        with self.db:
            self.db.executemany("insert into decisions values(?,?)", processed)
            self.db.execute(
                "update progress set seq=?,seen=seen+?,complete=complete+? where account=?",
                (last, len(processed), scores, self.account),
            )
            # Only the monitor's derived cache rotates. No edits to the trade database.
            self.db.execute("delete from decisions where seq<=?", (last - 30000,))
        self.seq = last
        self.seen += len(processed)
        self.complete += scores

    def tick(self, event):
        now = event["at"]
        if event["type"] == "start":
            self.window = Window(now, event["symbols"])
            self.sessions = event["sessions"]
            return
        if event["type"] == "gap":
            self.window = None
            return
        if event["source"] and event["source"] != self.account:
            raise ValueError("Paper account changed")
        if not event["connected"]:
            self.window = None
        w = self.window
        if w:
            w.batch(now, event["events"])
        if event["source"]:
            self.update(now)
        latest = [
            json.loads(x)
            for (x,) in self.db.execute(
                "select payload from decisions order by seq desc limit 100"
            )
        ]
        return {
            "version": 1,
            "mode": "research",
            "desk": "meme",
            "at": now,
            "account": self.account,
            "connected": bool(
                event["source"] and w and now - w.last < 10000 and w.total > w.excluded
            ),
            "markets": len(w.symbols) if w else 0,
            "last": w.last if w else None,
            "session": w.start if w else None,
            "sessions": self.sessions,
            "prints": w.prints if w else 0,
            "events": w.total - w.excluded if w else 0,
            "since": self.since,
            "seen": self.seen,
            "complete": self.complete,
            "rows": latest,
        }


def main():
    target = Path(os.environ["RUNTIME_DIRECTORY"]) / "quant.json"
    monitor = Monitor(
        os.environ["MEME_DB"], Path(os.environ["STATE_DIRECTORY"]) / "decisions.db"
    )
    for raw in sys.stdin:
        data = monitor.tick(json.loads(raw))
        if data:
            tmp = target.with_suffix(".tmp")
            tmp.write_text(json.dumps(data, allow_nan=False, separators=(",", ":")))
            tmp.replace(target)


if __name__ == "__main__":
    main()
