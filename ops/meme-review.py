"""Produce a shareable local snapshot from the Meme audit. Never embed raw books."""
import csv
import json
import math
import sys
from pathlib import Path

directory = Path(sys.argv[1])
activation = int(sys.argv[2])


def table(name):
    with (directory / (name+".csv")).open() as f:
        return list(csv.DictReader(f))


summary = json.loads((directory/"meme-summary.json").read_text())
fills = table("meme-fills")
quant = table("meme-quant")
closed = [x for x in fills if x["net"]]
if (len(fills) != summary["fills"] or len(closed) != summary["actual"]["closed"]
        or not math.isclose(sum(float(x["net"]) for x in closed),
                            summary["actual"]["netUSD"],abs_tol=1e-5)):
    raise ValueError("Receipt and research cutoffs differ")
cells = []
by_key = {(y["scanner"], y["side"], y["tf"]): y for y in quant}
for x in table("meme-scanner-side-frame"):
    y = by_key[(x["scanner"], x["side"], x["tf"])]
    if any(x[k] != y[k] for k in ("scanner","tf","side","closed")):
        raise ValueError("Scanner mismatch")
    cells.append({**x, **y})
if len(cells) != 40:
    raise ValueError("Missing scanner groups")
data = dict(at=summary["at"],cash=summary["cash"],activation=activation,cells=cells,
            journal=[[x[k] for k in ("scanner","side","tf","symbol","time","reason","price",
                                      "fee","net","margin","leverage","waived")] for x in fills],
            walk=[x for x in table("meme-walk") if x["scanner"]=="Momentum"
                  and x["side"]=="short" and x["tf"]=="3m"
                  and x["variant"] in ("base","vrAligned","noVolatilityShift","alignedAndNoShift")])
template = Path(__file__).with_suffix(".html").read_text()
(directory/"Meme-Paper.html").write_text(template.replace("__DATA__",json.dumps(data).replace("<",r"\u003c")))
