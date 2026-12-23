"""Receipt-time forward scoring and observed public-tape coverage. Read-only."""

import argparse
import json
import math
from collections import Counter, defaultdict
from itertools import product
from pathlib import Path
from types import SimpleNamespace

from .flow import Tape
from .policy import assess, fit, state
from .replay import FRAMES, SCANNERS
from .study import breakdown, save_csv


def score(data, tape, out):
    entries = {x["id"]: x for x in data["fills"] if x["net"] is None}
    exits = {x["id"]: x for x in data["fills"] if x["net"] is not None}
    if len(exits) != data["account"]["closed"] or len(entries) != len(exits) + len(
        data["account"]["positions"]
    ):
        raise ValueError("Ledger mismatch")
    if (
        len(entries) + len(exits) != len(data["fills"])
        or not set(exits) <= set(entries)
        or set(entries) - set(exits) != {p["id"] for p in data["account"]["positions"]}
        or not math.isclose(
            sum(x["net"] for x in exits.values()), data["account"]["net"], abs_tol=1e-7
        )
    ):
        raise ValueError("Receipt pairing or net mismatch")
    if data["at"] < tape.end:
        raise ValueError("Export the ledger after the capture ends")
    outcome = defaultdict(list)
    for key, x in exits.items():
        f = entries[key]
        p = f["position"]
        risk = abs(p["entry"] - p["stop"]) * p["qty"] * p["asset"]["cv"]
        outcome[(x["scanner"], x["side"], x["tf"])].append(
            SimpleNamespace(
                at=f["time"],
                exit=x["time"],
                net=x["net"],
                risk=risk,
                reason=x["reason"],
            )
        )
    signals = []
    models = {}
    for s in data["signals"]:
        when = s["at"]
        if not tape.start <= when <= tape.end:
            continue
        k = s["scanner"], s["side"], s["tf"]
        # Freeze one prior per cell at capture start. Do not use a later exit.
        if k not in models:
            models[k] = fit(outcome[k], tape.start)
        model = models[k]
        sign = 1 if s["side"] == "long" else -1
        r = s["reading"]
        signal_price = r["price"]
        risk = sign * (signal_price - s["trigger"]["stop"]) / signal_price
        state_at_signal = state(r.get("spark"), sign)
        flow = tape.estimate(s["symbol"], when, sign)
        reason = (
            assess(s["scanner"], state_at_signal, model, risk, flow)
            if risk > 0
            else "invalid direction"
        )
        signals.append(
            {
                "at": when,
                "symbol": s["symbol"],
                "scanner": s["scanner"],
                "side": s["side"],
                "tf": s["tf"],
                "decision": reason,
                "desk": s["status"],
                "prints": flow["trades"] if flow else None,
                "countReady": bool(flow and flow["counts"]),
                "quoteReady": bool(flow and flow["gm"]),
                "dispersion": (flow.get("counts") or {}).get("dispersion")
                if flow
                else None,
                "adverse": (flow.get("counts") or {}).get("adverse") if flow else None,
                "spreadBp": (flow.get("gm") or {}).get("spreadBp") if flow else None,
                "vr": state_at_signal.vr if state_at_signal else None,
                "shift": state_at_signal.shift if state_at_signal else None,
                "shock": state_at_signal.shock if state_at_signal else None,
                "p": model.get("p"),
                "kelly": model.get("halfKelly"),
                "sprt": model.get("evidence", {}).get("decision"),
                "band": model.get("band"),
                "tail": model.get("tail"),
                "net": exits.get(s["id"], {}).get("net"),
            }
        )
    flowrows = []
    for sym in sorted(tape.symbols):
        # Report a common cutoff, including abstentions on quiet contracts.
        for sign in (1, -1):
            obs = tape.estimate(sym, tape.end, sign) or {}
            flowrows.append(
                dict(
                    symbol=sym,
                    side="long" if sign == 1 else "short",
                    buckets=obs.get("buckets", 0),
                    trades=obs.get("trades", 0),
                    labels=obs.get("labels", 0),
                    fresh=obs.get("fresh", False),
                    **(obs.get("counts") or {}),
                    **(obs.get("gm") or {}),
                )
            )
    rows = []
    for k in product(SCANNERS, ("long", "short"), FRAMES):
        group = outcome[k]
        model = fit(group, tape.start)
        rows.append(
            dict(
                scanner=k[0],
                side=k[1],
                tf=k[2],
                **breakdown(group),
                priorN=model.get("n"),
                calibrationN=model.get("calibration"),
                breakEven=model.get("breakEven"),
                forecast=model.get("forecast"),
                p=model.get("p"),
                kelly=model.get("halfKelly"),
                sprt=model.get("evidence", {}).get("decision"),
            )
        )
    summary = dict(
        asOf=data["at"],
        cash=data["account"]["cash"],
        open=len(data["account"]["positions"]),
        receipts=len(data["fills"]),
        **breakdown([x for g in outcome.values() for x in g]),
        start=tape.start,
        end=tape.end,
        dropped=tape.excluded,
        trades=sum(map(len, tape.trades.values())),
        quotes=sum(map(len, tape.quotes.values())),
        reasons=dict(Counter(x["decision"] for x in signals)),
    )
    save_csv(out / "paper.csv", rows)
    save_csv(out / "flow.csv", flowrows)
    save_csv(out / "signals.csv", signals)
    (out / "paper.json").write_text(
        json.dumps(
            {"summary": summary, "rows": rows, "signals": signals, "flow": flowrows},
            allow_nan=False,
        )
    )
    print(summary)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    for name in ("book", "tape", "out"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    score(json.loads(args.book.read_text()), Tape(args.tape), args.out)
