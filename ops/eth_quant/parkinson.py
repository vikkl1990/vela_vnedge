from math import log


def parkinson(ranges):
    if not ranges or any(not hi >= lo > 0 for hi, lo in ranges):
        raise ValueError("Need valid high and low observations")
    return sum(log(h / l) ** 2 for h, l in ranges) / (4 * len(ranges) * log(2))
