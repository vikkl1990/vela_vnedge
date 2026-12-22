def expected_value(prob, win, loss, costs):
    if not 0 <= prob <= 1 or min(win, loss, costs) < 0:
        raise ValueError("Invalid EV inputs")
    return prob * win - (1 - prob) * loss - costs
