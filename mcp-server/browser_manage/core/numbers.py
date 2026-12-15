"""Numbers: the one clamp for caller-given values (BASE had seven inline copies) and the unit factors."""

import math
from typing import TypeGuard

# Unit factors, named so tool code holds no bare 1000/1024
MS_PER_S = 1000
KIB = 1024
MIB = 1 << 20


def is_number(value: object) -> bool:
    """Whether value is an int or float, not a bool (finite or not)."""
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def is_finite(value: object) -> TypeGuard[float]:
    """A finite int or float, not a bool; an int too big for a float isn't (JSON would have made it Infinity)."""
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def clamp(value: object, lo: int, hi: int, default: int) -> int:
    """An int argument within [lo, hi]; default when it isn't a finite number (a bool isn't one): clampNumber."""
    # math.isfinite raises OverflowError on an int too big for a float, as BASE's clamp did (the pipeline reports it)
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
        return default
    return min(max(int(value), lo), hi)


def clamp_float(value: float, lo: float, hi: float) -> float:
    """A float within [lo, hi] (no truncation: record's fps)."""
    return min(max(value, lo), hi)
