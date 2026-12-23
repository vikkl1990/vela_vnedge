"""Run from the repository root with PYTHONPATH=ops python3 -m meme_lab.study."""

import argparse
import csv
import gzip
import hashlib
import json
import random
from itertools import product
from pathlib import Path
from statistics import fmean, stdev

from .replay import (
    DAY,
    FRAMES,
    NORMAL,
    SCANNERS,
    SHOCK,
    STRESS,
    portfolio,
    samples,
    train,
)


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def save_csv(path, rows):
    with open(path, "w", newline="") as f:
        w = csv.DictWriter(
            f, fieldnames=list(dict.fromkeys(k for r in rows for k in r))
        )
        w.writeheader()
        w.writerows(rows)


def stats(trades, start, end, seed=1000):
    """Realised-only P&L. No annualisation of a short sample."""
    settled = sorted(
        [t for t in trades if t.exit and t.exit < end], key=lambda t: t.exit
    )
    curve = [[start, seed]]
    peak = value = seed
    drawdown = 0
    daily = [0.0] * ((end - start) // DAY)
    for t in settled:
        value += t.net
        peak = max(peak, value)
        drawdown = max(drawdown, 1 - value / peak)
        curve.append([t.exit, round(value, 5)])
        daily[(t.exit - start) // DAY] += t.net
    balances = seed
    returns = []
    for pnl in daily:
        returns.append(pnl / balances)
        balances += pnl
    n = len(settled)
    return {
        "closed": n,
        "unsettled": len(trades) - n,
        "wins": sum(t.net > 0 for t in settled),
        "net": round(value - seed, 6),
        "ddPct": round(100 * drawdown, 4),
        "sharpe": round(fmean(returns) / stdev(returns), 4)
        if len(daily) > 1 and stdev(returns) > 0
        else None,
        "daily": daily,
        "curve": curve + [[end, round(value, 5)]],
    }


def interval(values):
    """Paired moving-block bootstrap of cumulative differences. Descriptive only."""
    rand = random.Random(73)
    n = len(values)
    deltas = []
    for _ in range(2000):
        draw = []
        while len(draw) < n:
            i = rand.randrange(n)
            draw.extend((values[i], values[(i + 1) % n]))
        deltas.append(sum(draw[:n]))
    deltas.sort()
    return [round(deltas[i], 4) for i in (49, 1949)]


def breakdown(xs):
    n = len(xs)
    w = sum(t.net > 0 for t in xs)
    return {
        "closed": n,
        "wins": w,
        "wr": round(100 * w / n, 2) if n else None,
        "net": round(sum(t.net for t in xs), 6),
        "stops": sum(t.reason == "Stop" for t in xs),
    }


def cells(base, quant, end, context):
    for scanner, side, tf in product(SCANNERS, ("long", "short"), FRAMES):
        key = (scanner, side, tf)
        a = [x for x in base if x.cell == key and x.exit and x.exit < end]
        b = [x for x in quant if x.cell == key and x.exit and x.exit < end]
        selected = {(x.symbol, x.at) for x in b}
        dropped = [x for x in a if (x.symbol, x.at) not in selected]
        yield dict(
            **context,
            scanner=scanner,
            side=side,
            tf=tf,
            **breakdown(a),
            **{"quant_" + k: v for k, v in breakdown(b).items()},
            missedWins=sum(t.net > 0 for t in dropped),
            skippedStops=sum(t.reason == "Stop" for t in dropped),
            coverage="historical quotes unavailable"
            if scanner == "Liquidity"
            else "candle proxy",
        )


def run(history, btc, signals, out):
    out.mkdir(mode=0o700, exist_ok=True, parents=True)
    # Write policy and source digests before computing any evaluation results.
    manifest = {
        p.name: digest(p)
        for p in Path(__file__).parent.iterdir()
        if p.name
        in ("models.py", "policy.py", "flow.py", "replay.py", "signals.mjs", "study.py")
    }
    manifest.update(
        signals=digest(signals),
        benchmark=digest(btc),
        history={p.name: digest(p) for p in sorted(history.glob("*.json.gz"))},
    )
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2))
    records, table, excluded, diagnostics = [], [], [], []
    with gzip.open(out / "fits.json.gz", "wt") as preview:
        for dataset, fold, first in [("BTC", 30, 30), ("Meme", 7, 14)]:
            left, right, sets, counts = samples(
                history,
                btc,
                dataset,
                signals,
                {"normal": NORMAL, "stress": STRESS, "shock": SHOCK},
            )
            print(dataset, counts, flush=True)
            for name, summary in counts.items():
                diagnostics.append(dict(dataset=dataset, scenario=name, **summary))
            for i, cut in enumerate(range(left + first * DAY, right, fold * DAY), 1):
                until = cut + fold * DAY
                if until > right:
                    raise ValueError("Partial fold")
                fits = train(sets["normal"], cut)
                preview.write(
                    json.dumps(
                        {
                            "dataset": dataset,
                            "cut": cut,
                            "fits": {"|".join(k): v for k, v in fits.items()},
                        }
                    )
                    + "\n"
                )
                for scenario, tickets in sets.items():
                    context = {
                        "dataset": dataset,
                        "scenario": scenario,
                        "fold": i,
                        "start": cut,
                        "end": until,
                    }
                    a, reject_a = portfolio(tickets, fits, cut, until, "scanner")
                    b, reject_b = portfolio(tickets, fits, cut, until, "quant")
                    actual, candidate = stats(a, cut, until), stats(b, cut, until)
                    diff = [v - u for u, v in zip(actual["daily"], candidate["daily"])]
                    records.append(
                        dict(
                            **context,
                            baseline=actual,
                            candidate=candidate,
                            delta=round(sum(diff), 6),
                            interval=interval(diff),
                            edgeInterval=interval(candidate["daily"])
                            if candidate["closed"]
                            else None,
                        )
                    )
                    table.extend(cells(a, b, until, context))
                    for name, counts in [("scanner", reject_a), ("quant", reject_b)]:
                        for reason, n in counts.items():
                            excluded.append(
                                dict(**context, variant=name, reason=reason, n=n)
                            )
                    print(
                        dataset,
                        scenario,
                        i,
                        [
                            (x["closed"], x["wins"], x["net"], x["unsettled"])
                            for x in (actual, candidate)
                        ],
                        flush=True,
                    )
    save_csv(out / "cohorts.csv", table)
    save_csv(out / "exclusions.csv", excluded)
    save_csv(out / "coverage.csv", diagnostics)
    (out / "study.json").write_text(json.dumps(records, allow_nan=False))


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    for field in ("history", "btc", "signals", "out"):
        p.add_argument(field, type=Path)
    run(**vars(p.parse_args()))
