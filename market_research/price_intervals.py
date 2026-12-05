"""Exact closed-interval operations shared by the daily and Library Chan engines."""


def interval_direction(low, high, next_low, next_high):
    if next_high > high and next_low > low:
        return 1
    if next_high < high and next_low < low:
        return -1
    return 0


def initial_direction(bars):
    """First raw pair that establishes a direction after any leading inclusions."""
    for i in range(1, len(bars)):
        left, right = bars[i - 1], bars[i]
        direction = interval_direction(left.low, left.high, right.low, right.high)
        if direction:
            return i, direction
    return None


def included_bounds(low, high, next_low, next_high, direction):
    """New extremes for a pair already known to contain one another."""
    extreme = max if direction == 1 else min
    return extreme(low, next_low), extreme(high, next_high)


def fractal_kind(left_low, left_high, low, high, right_low, right_high):
    incoming = interval_direction(left_low, left_high, low, high)
    outgoing = interval_direction(low, high, right_low, right_high)
    if incoming == 1 and outgoing == -1:
        return "top"
    if incoming == -1 and outgoing == 1:
        return "bottom"
    return None
