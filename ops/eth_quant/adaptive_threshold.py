def adaptive_threshold(current, accepted, target=0.20, eta=0.005):
    if not 0 <= target <= 1 or not 0 <= accepted <= 1 or eta < 0:
        raise ValueError("Invalid acceptance rates")
    return max(0., min(1., current + eta * (accepted - target)))
