from statistics import fmean, pstdev


def z_score(value, history):
    sd = pstdev(history) if len(history) > 1 else 0
    return (value - fmean(history)) / sd if sd else None
