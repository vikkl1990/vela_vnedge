"""Read-only independent reconciliation of Meme Paper fills and P&L."""
import csv
import json
import math
import sqlite3
import sys
from pathlib import Path

db = sqlite3.connect(Path(sys.argv[1]).resolve().as_uri() + "?mode=ro", uri=True)
db.execute("BEGIN")
state = json.loads(db.execute("SELECT state FROM account WHERE id=1").fetchone()[0])
cash, fees, closed, wins, net = 1000, 0, 0, 0, 0
open_ids, seen = set(), set()
writer = None

def check(ok, why):
    if not ok:
        raise ValueError(why)

def equal(x, y):
    check(math.isclose(x, y, abs_tol=1e-8), f"{x} vs {y}")

for key, raw, receipt, status in db.execute("""
    SELECT r.id, r.data, r.depth, s.status
    FROM receipts r LEFT JOIN signals s ON s.id=json_extract(r.data,'$.id')
    ORDER BY r.at,r.rowid"""):
    f, evidence = json.loads(raw), json.loads(receipt)
    d, p = evidence["depth"], evidence["position"]
    a = p["asset"]
    check(key == f["order"] and status == "Filled", key)
    check(p["id"] == f["id"] and a["symbol"] == d["symbol"] == f["symbol"], key)
    check(p["side"] == f["side"] and p["qty"] == f["qty"] > 0, key)
    check(50-1e-8 <= p["margin"] <= 100 and p["leverage"] == 5, key)
    check(f["ready"] <= d["requested"] <= d["received"] <= f["time"], key)
    check(f["ready"] <= d["exchange"] <= d["received"]+250 and f["time"]-d["exchange"] <= 2000, key)
    identity = (d["symbol"], d["exchange"])
    check(identity not in seen, key)
    seen.add(identity)
    check(0 < d["bids"][0]["price"] < d["asks"][0]["price"], key)
    for side, sign in (("bids",-1),("asks",1)):
        prices = [l["price"]*sign for l in d[side]]
        check(prices == sorted(set(prices)) and all(l["size"]>0 for l in d[side]), key)
    entry = f["net"] is None
    long = p["side"] == "long"
    book = d["asks" if long == entry else "bids"]
    left, cost, count = p["qty"], 0, 0
    for level in book:
        take = min(left,level["size"])
        cost += level["price"] * take
        left -= take
        count += 1
        if left == 0:
            break
    check(left == 0 and count == f["levels"], key)
    fill = cost/p["qty"]
    equal(fill, f["price"])
    waived = not entry and 0 <= f["time"] - p["time"] <= 900000
    check(waived == f["waived"], key)
    fee = 0 if waived else cost * a["cv"] * a["fee"] * 1.18
    equal(fee, f["fee"])
    fees += fee
    cash -= fee
    if entry:
        equal(p["entry"], fill)
        equal(p["margin"], cost*a["cv"]/5)
        check(p["id"] not in open_ids, key)
        open_ids.add(p["id"])
    else:
        open_ids.remove(p["id"])
        gross = (fill-p["entry"]) * (1 if long else -1) * p["qty"] * a["cv"]
        cash += gross
        equal(gross-fee-p["fee"], f["net"])
        net += f["net"]
        closed += 1
        wins += int(f["net"] > 0)
    if writer is None:
        writer = csv.DictWriter(sys.stdout, fieldnames=list(f))
        writer.writeheader()
    writer.writerow(f)
check(open_ids == {p["id"] for p in state["positions"]}, "open positions")
for name, value in dict(net=net,closed=closed,wins=wins,fees=fees,cash=cash).items():
    equal(value,state[name])
print(json.dumps(dict(verified=len(seen),open=len(open_ids),closed=closed,wins=wins,
                      fees=fees,cash=cash,net=net)),file=sys.stderr)
