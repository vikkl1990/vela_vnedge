"""Download a fixed interval of public Delta India BTCUSD candles, failing on conflicts."""

import argparse
import gzip
import json
import os
import subprocess
import time
from pathlib import Path

BASE = "https://api.india.delta.exchange/v2/"


def fetch(path):
    for delay in (0.15, 1, 3, 10):
        time.sleep(delay)
        try:
            raw = subprocess.check_output(
                ["curl", "-fsS", "--max-time", "15", BASE + path]
            )
            result = json.loads(raw)
            if result["success"] and result["result"]:
                return result["result"]
        except (subprocess.CalledProcessError, ValueError, KeyError):
            continue
    raise RuntimeError(path)


def download(dst, end, days):
    if not 1 <= days <= 365 or end % 86400 or end > time.time():
        raise ValueError("Use a completed UTC day and 1–365 days of data")
    start = end - days * 86400
    product = fetch("products/BTCUSD")
    if product["symbol"] != "BTCUSD":
        raise ValueError("Incorrect product")
    by_time = {}

    def merge(left, right, retry=False):
        overlap = 0
        extra = {}
        result = fetch(
            f"history/candles?resolution=1m&symbol=BTCUSD&start={left}&end={right}"
        )
        for row in result:
            t = int(row["time"])
            if not start <= t < end:
                continue
            bar = [t] + [
                float(row[k]) for k in ("open", "high", "low", "close", "volume")
            ]
            if t % 60 or bar != extra.setdefault(t, bar) or bar != by_time.get(t, bar):
                raise ValueError(f"Conflicting or misaligned candle at {t}")
            overlap += t in by_time
        if not retry or overlap >= 2:
            by_time.update(extra)

    for left in range(start, end, 1900 * 60):
        merge(left, min(end, left + 1900 * 60))
    missing = set(range(start, end, 60)).difference(by_time)
    covered_until = start
    for t in sorted(missing):
        if t not in by_time and t >= covered_until:
            covered_until = t + 150 * 60
            merge(max(t - 100 * 60, start), min(t + 150 * 60, end), True)
    print(
        "Missing before and after overlap check",
        len(missing),
        (end - start) // 60 - len(by_time),
    )
    tmp = dst.with_suffix(".tmp")
    with gzip.open(tmp, "wt") as handle:
        json.dump(
            {
                "product": product,
                "start": start,
                "end": end,
                "rows": [by_time[t] for t in sorted(by_time)],
            },
            handle,
        )
    os.replace(tmp, dst)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dst", type=Path)
    parser.add_argument("--end", required=True, type=int)
    parser.add_argument("--days", type=int, default=120)
    args = parser.parse_args()
    download(args.dst, args.end, args.days)
