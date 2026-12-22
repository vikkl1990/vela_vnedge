"""Monotone calibration fitted on a separate, earlier time interval."""
from bisect import bisect_left
from collections import defaultdict


def isotonic(pairs):
    # Pool identical scores first, then merge adjacent blocks that violate monotonicity.
    groups = defaultdict(list)
    for p, y in pairs:
        if not 0 <= p <= 1 or y not in (0, 1):
            raise ValueError("Invalid calibration pair")
        groups[p].append(y)
    blocks = []
    for p, vals in sorted(groups.items()):
        blocks.append((p, p, sum(vals), len(vals)))
        while len(blocks) >= 2:
            l, r = blocks[-2:]
            if l[2] * r[3] <= r[2] * l[3]:
                break
            blocks[-2:] = [(l[0], r[1], l[2]+r[2], l[3]+r[3])]
    if not blocks:
        raise ValueError("Empty calibration set")
    upper = [b[1] for b in blocks]

    def calibrated(p):
        if not 0 <= p <= 1:
            raise ValueError("Invalid probability")
        i = min(bisect_left(upper, p), len(blocks)-1)
        lo, _, s, n = blocks[i]
        if i == 0 or p >= lo:
            return s/n
        _, x, count, total = blocks[i-1]
        return count/total + (s/n - count/total) * (p-x)/(lo-x)
    return calibrated
