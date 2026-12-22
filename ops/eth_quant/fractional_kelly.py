def fractional_kelly(mu, variance, fraction=0.5, cap=1.):
    if variance <= 0 or not 0 < fraction <= 1 or not 0 <= cap <= 1:
        raise ValueError("Invalid variance, fraction or cap")
    return max(0., min(cap, fraction * mu / variance))
