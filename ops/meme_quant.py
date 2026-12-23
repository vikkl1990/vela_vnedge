"""Read-only Meme research. No order, account or deployment interface."""
import csv
import json
import math
import statistics as st
import sys
from itertools import product
from pathlib import Path

FRAMES = ("1m", "3m", "5m", "15m", "30m")
SCANNERS = ("Momentum", "EMA 9/21", "Liquidity", "Band reclaim")


def payoff(net):
    """Beta(1,1) predictive mean. Binary Kelly is only a payoff diagnostic."""
    wins = [x for x in net if x > 0]
    losses = [-x for x in net if x <= 0]
    if not net:
        return {}
    p = (len(wins) + 1) / (len(net) + 2)
    result = dict(posteriorPct=p * 100)
    if not wins or not losses or not sum(losses):
        return result
    w, loss = st.mean(wins), st.mean(losses)
    result.update(avgWin=w, avgLoss=loss, breakEvenPct=100*loss/(w+loss),
                  estimatedEV=p*w-(1-p)*loss, halfKelly=max(0, (p-(1-p)*loss/w)/2))
    return result


def sequential(trades):
    """Freeze a payoff-based null after ten closes. Only count later entries.
    Descriptive likelihood, since concurrent trades can be highly dependent."""
    if len(trades) <= 10:
        return {}
    p = payoff([t["net"] for t in trades[:10]]).get("breakEvenPct")
    if not p or p >= 95:
        return {}
    p0, p1 = p/100, p/100 + 0.05
    ll, n = 0, 0
    for t in trades[10:]:
        if t["start"] <= trades[9]["end"]:
            continue
        ll += math.log(p1/p0 if t["net"] > 0 else (1-p1)/(1-p0))
        n += 1
        if abs(ll) >= math.log(19):
            break
    return dict(nullPct=p, sequentialN=n, logLR=ll,
                boundary="upper" if ll >= math.log(19) else "lower" if ll <= -math.log(19) else "none")


def conformal(trades):
    """Zero forecast in initial stop units. Only completed earlier trades calibrate."""
    hits = n = 0
    for i,t in enumerate(trades):
        errors = sorted(abs(z["net"] / z["risk"]) for z in trades[:i] if z["end"] < t["start"])
        if len(errors) < 19:
            continue
        q = errors[math.ceil(0.9 * (len(errors) + 1)) - 1]
        hits += abs(t["net"]) <= q*t["risk"]
        n += 1
    return dict(bandN=n, bandHitPct=100*hits/n if n else None)


def stress_move(closes, side, notional):
    """One bar GBM scenario with doubled sigma, zero drift and adverse 5% tail.
    This estimates a price shock only, never a realised trade or attainable price."""
    if not closes or len(closes) != 24 or min(closes) <= 0:
        return None
    vol = 2*st.stdev(math.log(b/a) for a,b in zip(closes, closes[1:]))
    if vol <= 1e-12:
        return None
    sign = 1 if side == "long" else -1
    return -sign*notional*math.expm1(-vol**2/2-sign*vol*1.6448536269514722)


def tail(net):
    """GPD method of moments, only with 50+ strict excesses in an individual cell."""
    losses = sorted(-x for x in net if x < 0)
    if not losses:
        return {}
    u = losses[math.ceil(0.9*len(losses))-1]
    excess = [x-u for x in losses if x > u]
    out = dict(excessCount=len(excess), worstLoss=max(losses))
    if len(excess) >= 50 and st.variance(excess) > 0:
        mean = st.mean(excess)
        shape = 0.5*(1-mean**2/st.variance(excess))
        if -0.5 < shape < 0.5:
            out.update(threshold=u, shape=shape, scale=mean*(1-shape))
    return out


def rows(data):
    signals = {s["id"]: s["reading"] for s in data["signals"]}
    trades = []
    for x in data["fills"]:
        if x["net"] is None:
            continue
        p = x["position"]
        units = p["qty"]*p["asset"]["cv"]
        trades.append(dict(group=(p["scanner"], p["side"], p["tf"]),
                           net=x["net"], end=x["time"], start=p["time"],
                           risk=abs(p["entry"]-p["stop"])*units,
                           shock=stress_move(signals[x["id"]].get("spark"),p["side"],units*p["entry"])))
    trades.sort(key=lambda t: t["end"])
    if len(trades) != data["account"]["closed"] or not math.isclose(
            sum(x["net"] for x in trades), data["account"]["net"], abs_tol=1e-7):
        raise ValueError("Incomplete ledger")
    for scanner,side,tf in product(SCANNERS,("short","long"),FRAMES):
        group = [x for x in trades if x["group"]==(scanner,side,tf)]
        net = [x["net"] for x in group]
        shocks = [x["shock"] for x in group if x["shock"] is not None]
        yield dict(scanner=scanner,side=side,tf=tf,closed=len(net),
                   winPct=100*sum(x>0 for x in net)/len(net) if net else None,
                   netUSD=sum(net), **payoff(net), **sequential(group),
                   **conformal(group), **tail(net), gbmN=len(shocks),
                   medianShockUSD=st.median(shocks) if shocks else None)


if __name__ == "__main__":
    data = json.loads(Path(sys.argv[1]).read_text())
    table = list(rows(data))
    with (Path(sys.argv[2]) / "meme-quant.csv").open("w",newline="") as f:
        writer = csv.DictWriter(f,fieldnames=list(dict.fromkeys(k for r in table for k in r)))
        writer.writeheader()
        for r in table:
            writer.writerow({k:round(v,6) if isinstance(v,float) else v for k,v in r.items()})
