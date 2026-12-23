"""Bounded public trade and quote tape. Never substitute candle volume for trade signs."""

import bisect
import collections
import gzip
import json
import math

from .models import flow_risk, glosten_milgrom

BUCKET_MS = 5000
QUOTE_AGE_MS = 2000


class Tape:
    def __init__(self, path):
        self.trades = collections.defaultdict(list)
        self.quotes = collections.defaultdict(list)
        self.excluded = 0
        with gzip.open(path, "rt") as f:
            header = json.loads(next(f))
            self.start = header["started"]
            self.symbols = header["symbols"]
            last = self.start
            self.end = None
            counts = collections.Counter()
            for line in f:
                row = json.loads(line)
                if "ended" in row:
                    if self.end or ("counts" in row and counts != row["counts"]):
                        raise ValueError("Public stream length mismatch")
                    self.end = row["ended"]
                    continue
                at, m = row["at"], row["msg"]
                if self.end or at < last or m["sy"] not in self.symbols:
                    raise ValueError("Discontinuous capture")
                counts[m["type"]] += 1
                last = at
                s = m["sy"]
                if m["type"] == "trades" and m.get("r") in ("t", "m"):
                    t = m["t"] // 1000
                    if (
                        -250 <= at - t <= 2000
                        and float(m["s"]) > 0
                        and float(m["p"]) > 0
                    ):
                        self.trades[s].append((at, t, 1 if m["r"] == "t" else -1))
                        continue
                elif m["type"] == "ob_l1":
                    t = m["lts"] // 1000
                    b, a = float(m["bp"]), float(m["ap"])
                    if (
                        -250 <= at - t <= QUOTE_AGE_MS
                        and 0 < b < a
                        and math.isfinite(a)
                    ):
                        self.quotes[s].append((at, t, (a + b) / 2))
                        continue
                self.excluded += 1
        if not self.end or self.end < last:
            raise ValueError("Unfinished public tape")

    def estimate(self, symbol, at, sign):
        """Use at most five minutes, with the last incomplete bucket discarded."""
        if not self.start <= at <= self.end or symbol not in self.symbols:
            return None
        right = at // BUCKET_MS * BUCKET_MS
        left = max(
            right - 60 * BUCKET_MS, math.ceil(self.start / BUCKET_MS) * BUCKET_MS
        )
        buckets = [[0, 0] for _ in range(left, right, BUCKET_MS)]
        qs = self.quotes[symbol]
        # Strict receive-time cut. Exchange timestamp checks prevent reversed labels.
        qs = qs[: bisect.bisect_left(qs, (at,))]
        if not qs:
            return None
        arrivals = [q[0] for q in qs]
        labels = []
        for rx, t, side in self.trades[symbol]:
            if rx >= right:
                break
            if rx < left:
                continue
            buckets[(rx - left) // BUCKET_MS][side < 0] += 1
            i = bisect.bisect_left(arrivals, rx) - 1
            while i >= 0 and qs[i][1] >= t:
                i -= 1
            if i < 0 or t - qs[i][1] > QUOTE_AGE_MS:
                continue
            j = bisect.bisect_left(arrivals, t + BUCKET_MS)
            while j < len(qs) and qs[j][1] < t + BUCKET_MS:
                j += 1
            if j < len(qs) and qs[j][0] - t - BUCKET_MS <= QUOTE_AGE_MS:
                labels.append((side, qs[i][2], qs[j][2]))
        fresh = at - qs[-1][1] <= QUOTE_AGE_MS and qs[-1][1] <= at
        gm = glosten_milgrom(labels, qs[-1][2]) if fresh else None
        return {
            "counts": flow_risk(buckets, sign),
            "gm": gm,
            "labels": len(labels),
            "buckets": len(buckets),
            "trades": sum(map(sum, buckets)),
            "fresh": fresh,
        }
