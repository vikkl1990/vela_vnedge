"""Pure, unit-tested estimators. Times in GBM must use the volatility's units."""

import itertools
from math import ceil, exp, expm1, fsum, isfinite, lgamma, log, sqrt
from statistics import fmean, variance


def gbm(s0, mu, sigma, t, shock):
    if s0 <= 0 or min(sigma, t) < 0:
        raise ValueError("Invalid price process")
    return s0 * exp((mu - sigma**2 / 2) * t + sigma * sqrt(t) * shock)


def kelly(p, payoff, fraction=0.5):
    """Long-only risk fraction. Zero means no estimated edge for the chosen side."""
    if not (0 <= p <= 1 and payoff > 0 and 0 <= fraction <= 1):
        raise ValueError("Invalid odds")
    return fraction * max(0, p - (1 - p) / payoff)


def beta_binomial(wins, n, alpha=1, beta=1):
    if not (0 <= wins <= n and alpha > 0 and beta > 0):
        raise ValueError("Invalid evidence")
    return (wins + alpha) / (n + alpha + beta)


def poisson(k, rate):
    if rate < 0 or not isinstance(k, int) or k < 0:
        raise ValueError("Invalid count")
    if not rate:
        return float(k == 0)
    return exp(k * log(rate) - rate - lgamma(k + 1))


def skellam(k, buys, sells):
    """P(B-S=k) by convolution. Limit the shorter tail beyond 12 standard deviations."""
    if not isinstance(k, int) or min(buys, sells) < 0:
        raise ValueError("Invalid order flow")
    if k < 0:
        return skellam(-k, sells, buys)
    hi = ceil(sells + 12 * sqrt(sells) + 20)
    lo = max(0, int(sells - 12 * sqrt(sells) - 20))
    return fsum(poisson(i + k, buys) * poisson(i, sells) for i in range(lo, hi + 1))


def flow_risk(buckets, sign):
    """Expected aggressor count imbalance per bucket and probability of adverse flow."""
    if sign not in (-1, 1) or len(buckets) < 12:
        return None
    buys, sells = zip(*buckets)
    if not all(isinstance(x, int) and x >= 0 for pair in buckets for x in pair):
        raise ValueError("Invalid bucket")
    a, b = fmean(buys), fmean(sells)
    if min(sum(buys), sum(sells)) < 5:
        return None
    fav, adverse = (a, b) if sign == 1 else (b, a)
    # Integrate P(favourable < adverse) by the Poisson CDF. No normal approximation.
    total = 0.0
    cdf = 0.0
    for j in range(ceil(adverse + 12 * sqrt(adverse) + 21)):
        total += cdf * poisson(j, adverse)
        cdf += poisson(j, fav)
    return {
        "buys": a,
        "sells": b,
        "dispersion": max(variance(buys) / a, variance(sells) / b),
        "adverse": total,
        "tie": skellam(0, a, b),
    }


def glosten_milgrom(samples, mid, minimum=5):
    """Empirical conditional future mid, scaled to the current mid.
    Inputs contain only matured (aggressor, mid before trade, future mid) triples.
    An inverted estimate is retained as a diagnostic, never a tradable quote.
    """
    if mid <= 0:
        raise ValueError("Invalid reference")
    sides = {1: [], -1: []}
    for side, before, after in samples:
        if side not in sides or min(before, after) <= 0:
            raise ValueError("Invalid quote label")
        sides[side].append(after / before - 1)
    if min(map(len, sides.values())) < minimum:
        return None
    buy, sell = fmean(sides[1]), fmean(sides[-1])
    return {
        "ask": mid * (1 + buy),
        "bid": mid * (1 + sell),
        "spreadBp": (buy - sell) * 1e4,
        "buyN": len(sides[1]),
        "sellN": len(sides[-1]),
    }


def evt(losses, probability=0.001, minimum=50):
    """Peaks over threshold. Input is a signed loss series including profitable trades.
    Return unconditional VaR and expected shortfall, in input units, or abstain.
    """
    positive = sorted(x for x in losses if x > 0)
    if len(positive) < minimum * 10:
        return None
    u = positive[ceil(0.9 * len(positive)) - 1]
    excess = [x - u for x in positive if x > u]
    if len(excess) < minimum or variance(excess) <= 0:
        return None
    mean = fmean(excess)
    xi = 0.5 * (1 - mean**2 / variance(excess))
    rate = len(excess) / len(losses)
    if not (-0.5 < xi < 0.5 and 0 < probability < rate):
        return None
    scale = mean * (1 - xi)
    logratio = log(rate / probability)
    var = u + scale * (expm1(xi * logratio) / xi if abs(xi) > 1e-8 else logratio)
    return {
        "shape": xi,
        "scale": scale,
        "threshold": u,
        "excess": len(excess),
        "var": var,
        "es": var + (scale + xi * (var - u)) / (1 - xi),
    }


def sprt(outcomes, p0, p1, alpha=0.05, beta=0.05):
    if not 0 < p0 < p1 < 1 or not (alpha > 0 and beta > 0 and alpha + beta < 1):
        raise ValueError("Invalid hypotheses")
    lo, hi = log(beta / (1 - alpha)), log((1 - beta) / alpha)
    ll = 0.0
    n = 0
    for n, win in enumerate(outcomes, 1):
        ll += log(p1 / p0) if win else log((1 - p1) / (1 - p0))
        if ll >= hi or ll <= lo:
            break
    return {
        "n": n,
        "logLR": ll,
        "decision": "upper" if ll >= hi else "lower" if ll <= lo else "open",
    }


def returns(closes):
    if any(not isfinite(x) or x <= 0 for x in closes):
        raise ValueError("Bad close")
    return [log(b / a) for a, b in itertools.pairwise(closes)]


def sample_variance(xs):
    mu = fmean(xs)
    return fsum((x - mu) ** 2 for x in xs) / (len(xs) - 1)


CHANGE_LIMIT = log(20)


def cusum(r, warmup=15, multiple=2, threshold=CHANGE_LIMIT):
    if len(r) <= warmup or warmup < 2 or multiple <= 1:
        return None
    base = sample_variance(r[:warmup])
    if base <= 1e-24:
        return None
    c = 0
    for v in r[warmup:]:
        c = max(0, c + (1 - multiple**-2) * v * v / (2 * base) - log(multiple))
        if c >= threshold:
            return True
    return False


def variance_ratio(r, q=4):
    if q < 2 or len(r) <= q:
        return None
    base = sample_variance(r)
    if base <= 1e-24:
        return None
    return sample_variance([sum(r[i : i + q]) for i in range(len(r) - q + 1)]) / (
        q * base
    )


def conformal(errors, forecast, scale, coverage=0.9):
    """Split conformal order statistic. Supply earlier absolute, scaled residuals."""
    if (
        not 0 < coverage < 1
        or scale <= 0
        or any(x < 0 or not isfinite(x) for x in errors)
    ):
        raise ValueError("Invalid calibration")
    k = ceil((len(errors) + 1) * coverage)
    if k > len(errors) or len(errors) < 19:
        return None
    radius = sorted(errors)[k - 1] * scale
    return forecast - radius, forecast + radius
