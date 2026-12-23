"""Candle sensitivity engine. No exchange orders. Time units are UTC seconds."""

import gzip
import json
import math
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path

from .policy import State, assess, fit, state

DAY = 86400
FRAMES = ("1m", "3m", "5m", "15m", "30m")
SCANNERS = ("Momentum", "EMA 9/21", "Liquidity", "Band reclaim")


@dataclass(frozen=True, slots=True)
class Market:
    cv: float
    tick: float
    fee: float
    maintenance: float
    bars: dict


@dataclass(frozen=True, slots=True)
class Scenario:
    delay: int = 60
    slip_bp: float = 2
    participation: float = 0.1
    waiver: bool = True
    shock: bool = False


NORMAL = Scenario()
SHOCK = Scenario(delay=120, slip_bp=7, participation=0.025, waiver=False, shock=True)
STRESS = Scenario(delay=120, slip_bp=7, participation=0.025, waiver=False)


@dataclass(slots=True)
class Ticket:
    symbol: str
    cell: tuple
    at: int
    enter: int
    exit: int
    margin: float
    risk: float
    fee: float
    net: float
    reason: str
    market: State | None
    qty: int
    stop_fraction: float
    planned: float


def read(path):
    with gzip.open(path, "rt") as src:
        return json.load(src)


def markets(history, btc):
    if btc:
        src = read(btc)
        p = src["product"]
        if p["symbol"] != "BTCUSD":
            raise ValueError("Wrong benchmark")
        yield (
            "BTCUSD",
            Market(
                float(p["contract_value"]),
                float(p["tick_size"]),
                float(p["taker_commission_rate"]) * 1.18,
                float(p["maintenance_margin"]) / 100,
                {t: (o, h, l, c, v) for t, o, h, l, c, v in src["rows"]},
            ),
            src["start"],
            src["end"],
        )
        return
    for f in sorted(Path(history).glob("*-1m.json.gz")):
        src = read(f)
        p = src["a"]
        if (
            p["symbol"] in ("BTCUSD", "ETHUSD", "SOLUSD")
            or not p["active"]
            or p["maxLev"] < 5
        ):
            raise ValueError("Invalid Meme catalogue")
        bars = {
            r["time"]: tuple(
                float(r[k]) for k in ("open", "high", "low", "close", "volume")
            )
            for r in src["rows"]
        }
        yield (
            p["symbol"],
            Market(p["cv"], p["tick"], p["fee"] * 1.18, p["maintenance"], bars),
            src["end"] - 28 * DAY,
            src["end"],
        )


def trade(m, symbol, cell, at, stop, closes, scenario, until, counts):
    _scanner, side, tf = cell
    direction = 1 if side == "long" else -1
    frame = int(tf[:-1]) * 60
    t = at + scenario.delay
    bars = m.bars
    first = bars.get(t)
    past = bars.get(t - 60)
    if t >= until or not first or not first[4] or not past or not past[4]:
        counts["no_entry_print"] += 1
        return None

    def adverse(px, sign):
        raw = px * (1 + sign * scenario.slip_bp / 10000) / m.tick
        return (math.ceil(raw) if sign > 0 else math.floor(raw)) * m.tick

    price = adverse(first[0], direction)
    if price <= 0:
        counts["invalid"] += 1
        return None
    qty = math.ceil(250 / (price * m.cv) - 1e-10)
    units = qty * m.cv
    margin = units * price / 5
    entry_fee = units * price * m.fee
    dist = direction * (price - stop)
    risk = dist * units
    total_risk = risk + entry_fee + stop * units * m.fee
    target = round((price + direction * 2 * dist) / m.tick) * m.tick
    if (
        not 50 - 1e-8 <= margin <= 100
        or dist <= m.tick * 1e-8
        or stop <= 0
        or target <= 0
        or dist / price + m.maintenance >= 0.2
        or total_risk > 10
        or abs(price / closes[-1] - 1) > 0.015
    ):
        counts["invalid"] += 1
        return None
    # Prior completed volume screens entry size. It cannot certify actual depth.
    if past[4] * scenario.participation < qty:
        counts["thin"] += 1
        return None
    regime = state(closes, direction)
    result = Ticket(
        symbol,
        cell,
        at,
        t,
        0,
        margin,
        risk,
        entry_fee,
        0,
        "open",
        regime,
        qty,
        dist / price,
        total_risk,
    )
    # Outstanding exits wait for a printed open. Gaps and skipped minutes
    # are counted, never interpolated. Slippage also applies to exits.
    due = t + 12 * frame
    reason = "Time"
    ready = due + scenario.delay
    gap = False
    for now in range(t, min(due, until), 60):
        row = bars.get(now)
        if not row:
            gap = True
            continue
        _, hi, lo, _, v = row
        if v <= 0:
            continue
        # A synthetic adverse wick every sixth UTC hour, on top of stress.
        # This is a paired loss scenario, never evidence of an actual print.
        if scenario.shock and now % 21600 < 900:
            lo = min(lo, row[0] * 0.98) if direction > 0 else lo
            hi = max(hi, row[0] * 1.02) if direction < 0 else hi
        hit = lo <= stop if direction > 0 else hi >= stop
        take = hi >= target if direction > 0 else lo <= target
        if hit or take:
            reason = "Stop" if hit else "Target"
            ready = now + 60 + scenario.delay
            break
    if gap:
        counts["holding_gap"] += 1
    for now in range(ready, until, 60):
        row = bars.get(now)
        if row and row[4] > 0:
            gap_cost = 0.01 if scenario.shock and now % 21600 < 900 else 0
            px = adverse(row[0] * (1 - direction * gap_cost), -direction)
            if px <= 0:
                continue
            fee = 0 if scenario.waiver and now - t <= 900 else px * units * m.fee
            result.net = direction * (px - price) * units - entry_fee - fee
            result.exit = now
            result.reason = reason
            break
    if not result.exit:
        counts["unsettled"] += 1
    return result


def samples(history, btc, dataset, signals, scenarios):
    sources = {}
    begin = end = None
    for symbol, m, left, right in markets(history, btc if dataset == "BTC" else None):
        if begin is not None and (begin, end) != (left, right):
            raise ValueError("Mixed windows")
        sources[symbol] = m
        begin, end = left, right
    if not sources:
        raise ValueError("No instruments")
    results = {name: [] for name in scenarios}
    counts = {name: Counter() for name in scenarios}
    with gzip.open(signals, "rt") as stream:
        for line in stream:
            symbol, tf, scanner, side, at, stop, closes = json.loads(line)
            if symbol not in sources:
                continue
            for name, scenario in scenarios.items():
                counts[name]["signals"] += 1
                t = trade(
                    sources[symbol],
                    symbol,
                    (scanner, side, tf),
                    at,
                    stop,
                    closes,
                    scenario,
                    end,
                    counts[name],
                )
                if t:
                    results[name].append(t)
    for xs in results.values():
        xs.sort(key=lambda x: (x.enter, x.symbol))
    return begin, end, results, counts


def train(tickets, cut):
    groups = defaultdict(list)
    for x in tickets:
        if x.exit and x.exit < cut:
            groups[x.cell].append(x)
    return {key: fit(values, cut) for key, values in groups.items()}


def portfolio(tickets, models, left, right, variant, seed=1000):
    # Same price paths in each arm. No role in production sizing or execution.
    opened = {}
    booked_until = {}
    cash = seed
    filled = []
    rejected = Counter()
    for t in tickets:
        if t.at < left or t.enter >= right:
            continue
        # Purge the potential holding horizon without consulting the future exit.
        if t.enter + 12 * int(t.cell[2][:-1]) * 60 + 300 >= right:
            rejected["fold embargo"] += 1
            continue
        if booked_until.get(t.symbol, -1) >= t.at:
            rejected["occupied at signal"] += 1
            continue
        for symbol, x in list(opened.items()):
            if x.exit and x.exit < t.enter:
                cash += x.net + x.fee
                del opened[symbol]
        model = models.get(t.cell, {})
        cap = min(1000, cash)
        if variant == "quant":
            reason = assess(t.cell[0], t.market, model, t.stop_fraction)
            # Candle ablation stops before flow and final release checks.
            if reason != "missing flow":
                rejected[reason] += 1
                continue
            if model["halfKelly"] * cap < t.planned:
                rejected["kelly below minimum lot"] += 1
                continue
        if (
            cash < 700
            or len(opened) >= 10
            or t.symbol in opened
            or t.margin + t.fee > cash - sum(x.margin for x in opened.values())
            or t.planned > 0.01 * cap
            or t.planned + sum(x.planned for x in opened.values()) > 0.05 * cap
        ):
            rejected["portfolio"] += 1
            continue
        cash -= t.fee
        opened[t.symbol] = t
        booked_until[t.symbol] = t.exit or right
        filled.append(t)
    return filled, rejected
