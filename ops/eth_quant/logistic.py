from math import exp
from statistics import fmean, pstdev


def sigmoid(x):
    return 1 / (1 + exp(-max(-600, min(600, x))))


def fit(x, y, epochs=12):
    if not x or len(x) != len(y) or set(y) != {0, 1}:
        raise ValueError("Need both classes and matched observations")
    columns = list(zip(*x, strict=True))
    means = list(map(fmean, columns))
    scales = [pstdev(c) or 1 for c in columns]

    def transform(row):
        return [1] + [max(-6, min(6, (v - m) / s))
                      for v, m, s in zip(row, means, scales, strict=True)]

    rows = [transform(r) for r in x]
    weights = [0.] * (len(columns) + 1)
    for _ in range(epochs):
        err = [sigmoid(sum(map(float.__mul__, weights, r))) - label for r, label in zip(rows, y)]
        for i, w in enumerate(weights):
            grad = sum(e * r[i] for e, r in zip(err, rows)) / len(rows)
            weights[i] -= 0.45 * (grad + (0.02 * w if i else 0))
    return lambda row: sigmoid(sum(a * b for a, b in zip(transform(row), weights)))
