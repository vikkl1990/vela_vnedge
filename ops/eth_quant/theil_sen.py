from statistics import median


def theil_sen(x, y):
    if len(x) != len(y):
        raise ValueError("Unpaired observations")
    slopes = [(y[j] - y[i]) / (x[j] - x[i]) for j in range(len(x))
              for i in range(j) if x[i] != x[j]]
    return median(slopes) if slopes else None
