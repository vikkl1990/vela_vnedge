from math import ceil
from statistics import fmean


def expected_shortfall(losses, confidence=0.975):
    if not losses or not 0 < confidence < 1:
        raise ValueError("Invalid loss sample or confidence")
    # Equal-weight empirical tail, with deterministic handling of ties at VaR.
    n = max(1, ceil(len(losses) * (1 - confidence) - 1e-10))
    return fmean(sorted(losses, reverse=True)[:n])
