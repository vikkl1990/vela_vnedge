"""Frozen research policy, separate from order routing. No rolling fit inside a test fold."""

from dataclasses import dataclass
from math import sqrt
from statistics import fmean

from .models import (
    beta_binomial,
    conformal,
    cusum,
    evt,
    gbm,
    kelly,
    returns,
    sample_variance,
    sprt,
    variance_ratio,
)


@dataclass(frozen=True, slots=True)
class State:
    vr: float
    shift: bool
    shock: float


def state(closes, sign):
    if not closes or len(closes) != 24:
        return None
    r = returns(closes)
    vr, shift = variance_ratio(r), cusum(r)
    if vr is None or shift is None:
        return None
    price = gbm(1, 0, 2 * sqrt(sample_variance(r)), 1, -sign * 1.6448536269514722)
    return State(vr, shift, abs(price - 1))


def fit(history, cut):
    # Payoffs in initial stop units. Purge labels overlapping the forecast or
    # calibration split. Never learn a probability from the test outcomes.
    prior = sorted(
        (x for x in history if x.exit and x.exit < cut), key=lambda x: x.exit
    )
    if len(prior) < 40:
        return {}
    split = len(prior) // 2
    train = prior[:split]
    calibration = [x for x in prior[split:] if x.at > train[-1].exit]
    wins = [x.net / x.risk for x in train if x.net > 0]
    losses = [-x.net / x.risk for x in train if x.net <= 0]
    if not wins or not losses or not sum(losses):
        return {}
    p = beta_binomial(len(wins), len(train))
    w, l = fmean(wins), fmean(losses)
    p0 = l / (w + l)
    test = sprt([x.net > 0 for x in calibration], p0, min(p0 + 0.05, (1 + p0) / 2))
    forecast = p * w - (1 - p) * l
    interval = conformal(
        [abs(x.net / x.risk - forecast) for x in calibration], forecast, 1
    )
    return {
        "n": len(train),
        "calibration": len(calibration),
        "p": p,
        "breakEven": p0,
        "forecast": forecast,
        "halfKelly": kelly(p, w / l),
        "evidence": test,
        "band": interval,
        "tail": evt([-x.net / x.risk for x in train]),
    }


def assess(scanner, market, model, risk_fraction, flow=None):
    """Return both the candle ablation and full decision. Missing data never votes yes."""
    if not market:
        return "no price history"
    if market.shift:
        return "volatility shift"
    if not (market.vr < 1 if scanner == "Band reclaim" else market.vr > 1):
        return "variance ratio"
    if market.shock > 2 * risk_fraction:
        return "price shock"
    if not model or not model["band"]:
        return "insufficient calibration"
    if model["forecast"] <= 0 or not model["halfKelly"]:
        return "negative expectancy"
    if model["evidence"]["decision"] == "lower":
        return "sequential rejection"
    if model["band"][0] < -3:
        return "wide forecast"
    if model["tail"] and model["tail"]["es"] > 5:
        return "tail exposure"
    if not flow or not flow["counts"] or not flow["gm"]:
        return "missing flow"
    if flow["counts"]["dispersion"] > 2:
        return "overdispersed"
    if flow["counts"]["adverse"] >= 0.5:
        return "adverse flow"
    if not 0 <= flow["gm"]["spreadBp"] <= risk_fraction * 2500:
        return "adverse selection"
    if model["tail"] is None:
        return "insufficient tail data"
    if model["evidence"]["decision"] != "upper":
        return "sequential test pending"
    return "eligible for review"
