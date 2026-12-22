"""Training-only standardization and deterministic binary K-nearest-neighbor vote."""
from statistics import fmean, pstdev
from math import isfinite


def knn(train, k=250):
    train = list(train)
    if not isinstance(k, int) or k <= 0 or len(train) < k:
        raise ValueError("Insufficient training size")
    if any(len(row) != 3 or not all(map(isfinite, row)) or label not in (0, 1)
           for row, label in train):
        raise ValueError("Need a finite feature triple and a binary outcome")
    x, y = zip(*train)
    means = list(map(fmean, zip(*x)))
    scales = [pstdev(c) or 1.0 for c in zip(*x)]

    def transform(row):
        return tuple((v - mean) / scale for v, mean, scale in zip(row, means, scales, strict=True))

    xyz = [transform(r) for r in x]

    def vote(row):
        if not all(map(isfinite, row)):
            raise ValueError("Invalid query")
        a, b, c = transform(row)
        dist = [(i-a)*(i-a)+(j-b)*(j-b)+(z-c)*(z-c) for i, j, z in xyz]
        # Stable chronological tie breaking, never sort neighbors by outcome.
        ids = sorted(range(len(dist)), key=dist.__getitem__)[:k]
        return sum(y[i] for i in ids) / k
    return vote
