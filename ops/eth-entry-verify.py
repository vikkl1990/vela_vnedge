"""Independent read-only entry verifier. No strategy/runtime imports and no database access."""

import gzip
import hashlib
import json
import math
import re
import sys
from pathlib import Path

RULES = ("arrival", "improve", "pullback", "reclaim", "support")


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def equal(a, b, name):
    require(math.isfinite(a) and abs(a - b) < 1e-8, name)


def terms(config, opened, when, maker=False, closing=False):
    if closing:
        o = config.get("scalperOffer") or {}
        v = o.get("verification")
        start = o.get("joinedAt")
        if v:
            require(
                v["source"] == "delta-india-trading-preferences"
                and v["effectiveFrom"] >= v["verifiedAt"] > 0
                and re.fullmatch("[0-9a-f]{64}", v["accountHash"])
                and v["connectionRevision"],
                "Invalid waiver evidence",
            )
            start = max(v["effectiveFrom"], start or 0)
        if (
            o.get("enabled")
            and start is not None
            and opened >= start
            and "ETHUSD" not in o.get("excluded", [])
        ):
            minutes = o["majorsMinutes" if "ETHUSD" in o["majors"] else "othersMinutes"]
            if 0 <= when - opened <= minutes * 60000:
                return 0
    rate = config.get("makerFeeRatePct", config["feeRatePct"]) if maker else config["feeRatePct"]
    return rate * (100 + config.get("feeTaxPct", 0)) / 10000


def cash(p, cfg, price, at):
    fills = json.loads(p["fills"])["fills"]
    q, cv = p["qty"], p["contract_value"]
    require(
        fills[0]["reason"] == "entry"
        and fills[0]["liquidity"] == "taker"
        and fills[0]["qty"] == q
        and fills[0]["price"] == p["entry_price"],
        "Unsupported entry",
    )
    paid = q * cv * price * terms(cfg, at, at)
    gross = 0
    original = at == p["entry_at"] and price == p["entry_price"]
    if original:
        equal(paid, fills[0]["fee"], "Opening receipt fee")
    for f in fills[1:]:
        if f["reason"] == "funding":
            gross += f["pnl"]
            continue
        require(f["at"] >= at and 0 < f["qty"] <= q and f["reason"] != "liquidation", "Exit path")
        gross += (1 if p["side"] == "long" else -1) * (f["price"] - price) * cv * f["qty"]
        charge = cv * f["price"] * f["qty"] * terms(cfg, at, f["at"], f["liquidity"] == "maker", True)
        if original:
            equal(charge, f["fee"], "Closing receipt fee")
        paid += charge
        q -= f["qty"]
    require(q == 0, "Residual contracts")
    return gross - paid, paid


def quote(book, side, qty, skip):
    value = 0
    remaining = qty
    for level in sorted(book["asks" if side == 1 else "bids"], key=lambda x: side * x["price"]):
        spent = min(level["size"], skip)
        skip -= spent
        used = min(remaining, level["size"] - spent)
        value += used * level["price"]
        remaining -= used
    return None if remaining else value / qty


def depth_id(b):
    return (
        b["exchangeAt"],
        *(tuple(sorted((x["price"], x["size"]) for x in b[k])) for k in ("asks", "bids")),
    )


def permits(rule, x, old, direction, px, decision, signal):
    tick = decision["tick"]
    diff = direction * (signal["price"] - px)
    if rule == "arrival":
        return True
    if rule == "improve":
        return diff >= tick - 1e-8
    if rule == "pullback":
        return diff >= max(tick, abs(signal["price"] - decision["stop"]) * 0.1) - 1e-8
    if not old or x[0] - old[0] > 2000 or x[1] - old[1] > 2000:
        return False
    _, _, _, b, a, n, m = x
    _, _, _, pb, pa, pn, pm = old
    trend = direction * (b + a - pb - pa)
    if rule == "reclaim":
        first = pa if direction == 1 else pb
        return (
            trend > 0
            and direction * (decision["reference"] - first) >= tick - 1e-8
            and direction * (first - decision["stop"]) > 0
            and direction * (px - first) >= tick - 1e-8
        )
    demand = n - pn if b == pb else n if b > pb else -pn
    supply = m - pm if a == pa else m if a < pa else -pm
    activity = abs(demand) + abs(supply)
    return activity > 0 and trend >= 0 and direction * (demand - supply) >= 0.2 * activity


def first_fill(events, p, cfg, decision, sig, ready, rule, stress, pool):
    boundary = ready + (3000 if stress else 0)
    direction = 1 if p["side"] == "long" else -1
    levels = json.loads(p["tp"])
    stop = p["sl_original"]
    lev = json.loads(p["fills"])["marginLeverage"]
    bounds = cfg["ethScannerPaper"]
    require(
        cfg["requireQuote"]
        and cfg["useSpread"]
        and bounds["minLeverage"] <= lev <= min(bounds["maxLeverage"], cfg["maxLeverage"]),
        "Reservation",
    )
    prev = None
    for e in events:
        if e["kind"] == "gap":
            prev = None
            continue
        at, b, q = e["at"], e["book"], e["quote"]
        bid = max(b["bids"], key=lambda x: x["price"])
        ask = min(b["asks"], key=lambda x: x["price"])
        x = (at, b["exchangeAt"], b["receivedAt"], bid["price"], ask["price"], bid["size"], ask["size"])
        if min(x[1:3]) < boundary or max(x[1:3]) > at or at - min(x[1:3]) > 1000:
            prev = None
            continue
        if prev and any(u <= v for u, v in zip(x[:3], prev[:3])):
            continue
        old, prev = prev, x
        if not q or not 0 < q["bestBid"] < q["bestAsk"]:
            continue
        if not all(
            boundary <= t <= at and at - t <= min(1000, cfg["quoteMaxAgeMs"])
            for t in [q["timeMs"], q.get("bookTimeMs") or q["timeMs"], q["receivedAt"], *x[1:3]]
        ):
            continue
        if not all(
            0 <= decision["at"] - decision[k] <= min(1000, cfg["quoteMaxAgeMs"])
            for k in ("quote_at", "exchange_at")
        ):
            continue
        key = (rule, stress, direction, depth_id(b))
        used = pool.get(key, e["askUsed" if direction == 1 else "bidUsed"])
        walk = quote(b, direction, p["qty"], used)
        if walk is None:
            continue
        ref = max(q["bestAsk"], walk) if direction == 1 else min(q["bestBid"], walk)
        impact = cfg.get("quotedSlippageBps", 0)
        if cfg.get("depthUsdPerBp", 0) > 0:
            impact += ref * p["qty"] * p["contract_value"] / cfg["depthUsdPerBp"]
        px = ref * (1 + direction * impact / 10000) * (1 + direction * 0.0005 if stress else 1)
        reserved = decision["ask"] if direction == 1 else decision["bid"]
        if px > reserved + 1e-8 or direction * (px - reserved) > 1e-8:
            continue
        if direction * (px - decision["reference"]) > abs(decision["reference"] - decision["stop"]) * 0.1:
            continue
        if not (
            direction * (px - stop) > 0
            and direction * (px - decision["stop"]) > 0
            and levels
            and all(direction * (t - px) > 0 for t in levels + json.loads(decision["targets"]))
        ):
            continue
        margin = px * p["qty"] * p["contract_value"] / lev
        if not bounds["minMarginUsd"] <= margin <= bounds["maxMarginUsd"]:
            continue
        maintenance = json.loads(p["fills"])["maintenanceMarginPct"]
        if cfg["liquidation"] and (abs(px - stop) / px * 1.25 + maintenance / 100) * lev > 1:
            continue
        if not permits(rule, x, old, direction, px, decision, sig):
            continue
        pool[key] = used + p["qty"]
        return at, px, used
    return None


EXITS = ("earned-turn", "earned-flow")


def verify_exit(p, cfg, rule, clock, result, books, pool, until):
    receipt = result["retreat"]
    trigger = result["triggerEvidence"]
    at = trigger["at"]
    stress = clock == "stress"
    ready = at + cfg["latencyMs"] + (3000 if stress else 0)
    when = receipt["at"]
    direction = 1 if p["side"] == "long" else -1
    require(
        p["entry_at"] <= trigger["since"] <= at - 5000
        and trigger["samples"] >= 3
        and trigger["peakR"] >= 1
        and trigger["netR"] > 0
        and trigger["stopNetR"] < 0
        and direction * (trigger["stop"] - p["entry_price"]) >= 0
        and (rule != "earned-flow" or trigger["imbalance"] <= -0.2),
        "Unconfirmed retreat",
    )
    require(
        at in books
        and receipt["ready"] == ready
        and ready <= when <= ready + 3000
        and when == result["terminal"] < until
        and not result["stopped"]
        and when // 28800000 == at // 28800000,
        "Impossible exit clock",
    )
    qty = p["qty"]
    e = books[when]
    b = e["book"]
    require(
        all(ready <= t <= when and when - t <= 1000 for t in (b["exchangeAt"], b["receivedAt"]))
        and receipt["exchange"] == b["exchangeAt"]
        and receipt["received"] == b["receivedAt"],
        "Invalid exit book",
    )
    key = (rule, clock, direction, depth_id(b))
    used = pool.get(key, e["bidUsed" if direction == 1 else "askUsed"])
    require(qty == receipt["qty"] and used == receipt["used"], "Exit depth consumed twice")
    pool[key] = used + qty
    px = quote(b, -direction, qty, used) * (1 - direction * 0.0005 if stress else 1)
    equal(px, receipt["price"], "Exit price")
    units = p["contract_value"] * qty
    start = p["entry_at"]
    funding = sum(
        x["pnl"] for x in json.loads(p["fills"])["fills"] if x["reason"] == "funding" and x["at"] <= when
    )
    closing = px * units * terms(cfg, start, when, False, True)
    fees = p["entry_price"] * units * terms(cfg, start, start) + closing
    equal(closing, receipt["fee"], "Retreat fee")
    equal(fees, result["fees"], "Retreat costs")
    equal(direction * (px - p["entry_price"]) * units + funding - fees, result["value"], "Retreat net")
    equal(receipt["net"], result["value"], "Retreat receipt")


def verify(folder, result):
    content = result.read_bytes()
    rows = json.loads(content)
    packed = (folder / "controls.gz").read_bytes()
    d = json.loads(gzip.decompress(packed))
    require(
        rows["promotionEligible"] is False
        and d["start"] == rows["start"]
        and d["cutoff"] == rows["cutoff"],
        "Snapshot window",
    )
    positions = {p["id"]: p for p in d["positions"]}
    cells = {c["id"]: c for c in rows["cells"]}
    require(
        len(cells) == len(rows["cells"]) == len(positions) == len(d["positions"])
        and cells.keys() == positions.keys(),
        "Incomplete or duplicate controls",
    )
    decisions = {x["signal_id"]: x for x in d["decisions"]}
    signals = {x["id"]: x for x in d["signals"]}
    cfg = {x["id"]: json.loads(x["snapshot"])["paper"] for x in d["trade_policies"]}
    ready = {
        q["position_id"]: json.loads(q["depth"])["readyAt"]
        for q in d["entry_fill_evidence"]
        if q["position_id"] in positions
    }
    require(set(ready) == positions.keys() and len(positions) > 0, "Missing fill evidence")
    sources = {t["hash"]: t["source"] for t in d["scanner_source_versions"]}
    deadlines = {
        i: min(
            [x["trigger_at"] for x in d["paper_exit_intents"] if x["position_id"] == i]
            + [x["at"] for x in json.loads(p["fills"])["fills"] if x["reason"] not in ["entry", "funding"]]
        )
        for i, p in positions.items()
    }
    last = {i: p["entry_at"] for i, p in positions.items()}
    interrupted = set()
    waiting = sorted(positions, key=lambda i: (ready[i], i))
    events = {i: [] for i in positions}
    needed = {
        t
        for c in cells.values()
        for k in EXITS
        for v in c["results"][k].values()
        if v.get("changed")
        for t in (v["triggerEvidence"]["at"], v["terminal"])
    }
    books = {}
    active = set()
    idx = 0
    with gzip.open(folder / "events.gz") as stream:
        header = json.loads(next(stream))
        require(header["controls"] == hashlib.sha256(packed).hexdigest(), "Wrong tape")
        previous = 0
        end = False
        for line in stream:
            e = json.loads(line)
            require(not end and e["at"] >= previous, "Event order")
            previous = e["at"]
            if e["kind"] == "end":
                end = True
            if e["kind"] == "end":
                continue
            if e["kind"] == "book" and previous in needed:
                require(previous not in books, "Ambiguous receipt clock")
                books[previous] = e
            while idx < len(waiting) and ready[waiting[idx]] <= previous:
                active.add(waiting[idx])
                idx += 1
            for i in list(active):
                p = positions[i]
                if previous >= deadlines[i]:
                    active.remove(i)
                elif previous < p["entry_at"]:
                    if e["kind"] in ("book", "gap"):
                        events[i].append(e)
                else:
                    if e["kind"] == "gap" or previous - last[i] > 3000:
                        interrupted.add(i)
                    if e["kind"] == "book":
                        b = e["book"]
                        if (
                            p["entry_at"] <= b["exchangeAt"] <= previous
                            and previous - min(b["exchangeAt"], b["receivedAt"]) <= 1000
                            and quote(b, -1 if p["side"] == "long" else 1, p["qty"], 0) is not None
                        ):
                            last[i] = previous
        require(end and previous >= max(p["exit_at"] for p in positions.values()), "Truncated tape")
    interrupted.update(i for i in positions if deadlines[i] - last[i] > 3000)
    pool = {}
    checks = changed = exit_checks = exits = winners_cut = 0
    for i in waiting:
        p, c = positions[i], cells[i]
        conf = cfg[p["policy_id"]]
        s = signals[p["signal_id"]]
        v = decisions[s["id"]]
        require(
            p["bt"] == 0
            and p["symbol"] == "ETHUSD"
            and conf["ethScannerPaper"]["independentSides"]
            and p["scanner_id"] == c["scanner"] == s["scanner_id"]
            and p["tf"] == c["tf"] == s["tf"]
            and p["side"] == c["side"] == s["side"]
            and p["policy_id"] == c["policy"] == v["policy"]
            and s["at"] <= v["at"] <= ready[i] <= p["entry_at"]
            and c["verified"]
            and c["entryAt"] == p["entry_at"]
            and c["exitAt"] == p["exit_at"]
            and c["reason"] == p["exit_reason"]
            and c["ready"] == ready[i]
            and c["risk"] == p["risk_amount"]
            and c["source"]
            == next(t["source_hash"] for t in d["trade_policies"] if t["id"] == p["policy_id"])
            and set(c["results"]) == set(RULES + EXITS),
            "Identity mismatch",
        )
        require(
            s["action"] == "opened"
            and s["position_id"] == i
            and s["symbol"] == "ETHUSD"
            and s["bar_time"] + int(s["tf"][:-1]) * 60000 == c["closeAt"] <= v["at"]
            and (c.get("context") or {}).get("end", 0) <= v["at"]
            and d["start"] <= p["entry_at"] < p["exit_at"] < d["cutoff"]
            and hashlib.sha1(sources[c["source"]].encode()).hexdigest()[:12] == c["source"],
            "Decision clock or source",
        )
        actual, fees = cash(p, conf, p["entry_price"], p["entry_at"])
        equal(actual, p["realized_pnl"] - p["fees"], "Ledger")
        equal(fees, c["fees"], "Actual costs")
        equal(c["actual"], actual, "Actual net")
        until = deadlines[i]
        for key in EXITS:
            for clock in ["base", "stress"]:
                r = c["results"][key][clock]
                if not r.get("changed") and r.get("error") in (None, "Interrupted depth"):
                    require(
                        (i in interrupted) == (r.get("error") == "Interrupted depth"), "Exit depth coverage"
                    )
                if r.get("error"):
                    require("value" not in r, "Unverified exit")
                    continue
                if r["changed"]:
                    verify_exit(p, conf, key, clock, r, books, pool, until)
                    exits += 1
                else:
                    equal(actual, r["value"], "Scanner net")
                    equal(fees, r["fees"], "Scanner fees")
                    require(
                        r["terminal"] == p["exit_at"] and r["stopped"] == (p["exit_reason"] == "sl"),
                        "Scanner receipt",
                    )
                winners_cut += int(actual > 0 and r["value"] < actual - 1e-8)
                exit_checks += 1
        for key in RULES:
            for clock in ["base", "stress"]:
                r = c["results"][key][clock]
                fill = first_fill(events[i], p, conf, v, s, ready[i], key, clock == "stress", pool)
                if r.get("error") in (None, "Interrupted depth"):
                    require(
                        (i in interrupted) == (r.get("error") == "Interrupted depth"),
                        "Entry depth coverage",
                    )
                if r.get("error"):
                    require("value" not in r, "Unverified credit")
                    continue
                require(
                    bool(fill) == r["changed"] == bool(r.get("early")),
                    "First opportunity mismatch " + str(i) + " " + key,
                )
                at, px = p["entry_at"], p["entry_price"]
                if fill:
                    at, px, used = fill
                    require(
                        at == r["early"]["at"] < p["entry_at"] and used == r["early"]["used"], "Depth use"
                    )
                    equal(px, r["early"]["px"], "Price")
                    equal(
                        px * p["qty"] * p["contract_value"] * terms(conf, at, at),
                        r["early"]["fee"],
                        "Alternative fee",
                    )
                    require(
                        r["early"]["ready"] == ready[i] + (3000 if clock == "stress" else 0)
                        and at // 28800000 == p["entry_at"] // 28800000,
                        "Invalid entry time",
                    )
                    changed += 1
                net, paid = cash(p, conf, px, at)
                equal(r["value"], net, "Net")
                equal(r["fees"], paid, "Fees")
                require(
                    r["terminal"] == p["exit_at"] and r["stopped"] == (p["exit_reason"] == "sl"),
                    "Altered exit",
                )
                winners_cut += int(actual > 0 and r["value"] < actual - 1e-8)
                checks += 1
    return {
        "verified": True,
        "positions": len(cells),
        "checks": checks,
        "changed": changed,
        "interrupted": len(interrupted),
        "exitChecks": exit_checks,
        "exits": exits,
        "winnersCut": winners_cut,
        "digest": hashlib.sha256(content).hexdigest(),
    }


if __name__ == "__main__":
    print(json.dumps(verify(Path(sys.argv[1]), Path(sys.argv[2]))))
