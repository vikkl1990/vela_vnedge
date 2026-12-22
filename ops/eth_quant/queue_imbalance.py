from math import isfinite


def queue_imbalance(bid, ask):
    if not all(isfinite(n) and n >= 0 for n in (bid, ask)) or not bid + ask:
        return None
    return (bid - ask) / (bid + ask)
