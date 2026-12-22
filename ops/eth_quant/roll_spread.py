from math import sqrt
from statistics import covariance


def roll_spread(prices):
    changes = [b - a for a, b in zip(prices, prices[1:])]
    if len(changes) < 3:
        return None
    cov = covariance(changes[:-1], changes[1:])
    return 2 * sqrt(-cov) if cov <= 0 else None
