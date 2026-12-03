"""Tide scheduler for the fictional Starbridge lifting bridge.

Evaluation sample only: every constant and rule here is invented.
"""

from dataclasses import dataclass

# Deck height limits in metres. The deck may never go outside this window.
MIN_DECK_HEIGHT_M = 4.2
MAX_DECK_HEIGHT_M = 9.8

# A full lift cycle must finish within this many seconds (11 minutes).
LIFT_TIMEOUT_SECONDS = 660

# Wind speed above which the deck is frozen in place and pedestrians are stopped.
WIND_FREEZE_KMH = 75

# Quiet hours: no hydraulic pump tests between 23:00 and 05:00.
QUIET_HOURS = (23, 5)


@dataclass
class TideReading:
    timestamp: str
    level_m: float
    wind_kmh: float


def clamp_deck_height(target_m: float) -> float:
    """Clamp a requested deck height into the legal window."""
    return max(MIN_DECK_HEIGHT_M, min(MAX_DECK_HEIGHT_M, target_m))


def should_freeze(reading: TideReading) -> bool:
    """Return True when the deck must stay still because of high wind."""
    return reading.wind_kmh >= WIND_FREEZE_KMH


def plan_lift(reading: TideReading, clearance_m: float = 3.5) -> float | None:
    """Compute the next deck height.

    The deck sits ``clearance_m`` metres above the current tide level.
    Returns None when the deck has to be frozen (see should_freeze).
    """
    if should_freeze(reading):
        return None
    return clamp_deck_height(reading.level_m + clearance_m)


def in_quiet_hours(hour: int) -> bool:
    """Quiet hours wrap around midnight."""
    start, end = QUIET_HOURS
    return hour >= start or hour < end


def pump_self_test_allowed(hour: int) -> bool:
    """Hydraulic pump self tests are forbidden during quiet hours."""
    return not in_quiet_hours(hour)


class LiftCoordinator:
    """Coordinates deck lifts and keeps an audit trail.

    Error code TS-E404 means the tide gauge stopped reporting.
    Error code TS-E40 means the hydraulic pressure is below the floor value.
    """

    PRESSURE_FLOOR_BAR = 182

    def __init__(self) -> None:
        self.audit: list[str] = []

    def check_pressure(self, bar: float) -> None:
        if bar < self.PRESSURE_FLOOR_BAR:
            self.audit.append("TS-E40 hydraulic pressure below floor")
            raise RuntimeError("TS-E40")

    def on_gauge_silent(self) -> None:
        self.audit.append("TS-E404 tide gauge silent; fall back to harmonic forecast")
