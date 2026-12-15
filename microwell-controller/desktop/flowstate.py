"""Pure projection of the controller snapshot onto a read-only schematic."""
from math import isfinite
from typing import NamedTuple

from executor import MONITOR_INTERVAL

# Display policy only. Never change the driver's timeouts or the motion plan.
MAX_VISUAL_AGE = 3 * MONITOR_INTERVAL
# Application.poll samples playback every 200 ms, independent of the Tk animation timer.
PLAYBACK_SAMPLE_SECONDS = 0.2


class Frame(NamedTuple):
    activity: str
    direction: int = 0
    valve: int | None = None
    target: int | None = None
    piston: float | None = None


def _bounded(value, high):
    return type(value) in (int, float) and 0 <= value <= high and isfinite(value)


def _port(value):
    return value if type(value) is int and 1 <= value <= 8 else None


def pulse_summary(status, speed):
    """Return the current pulse ordinal and count when playback may skip a phase."""
    if (status.get("mode") != "simulation" or status.get("state") != "running"
            or status.get("paused") or status.get("checkpoint")
            or status.get("phase") not in ("pulse_on", "pulse_off")
            or type(speed) not in (int, float) or not 1 < speed < float("inf")):
        return None
    index, count = status.get("pulseIndex"), status.get("pulseCount")
    shortest = status.get("shortestPhaseSeconds")
    if (type(index) is not int or type(count) is not int or not 1 <= index <= count
            or type(shortest) not in (int, float) or not 0 <= shortest < float("inf")):
        return None
    # Use both the nominal interval and the actual time increment in case
    # drawing or window management delayed the previous playback update.
    elapsed = status.get("sampleIntervalSeconds", 0)
    if type(elapsed) not in (int, float) or not 0 <= elapsed < float("inf"):
        elapsed = 0
    if elapsed >= shortest or speed >= shortest / PLAYBACK_SAMPLE_SECONDS:
        return index, count
    return None


def frame(status, capacity=250, *, speed=1):
    """A command alone cannot establish flow, valve position or physical stop."""
    state = status.get("state", "idle")
    sim = status.get("mode") == "simulation"
    if status.get("recoveryRequired") and not sim:
        return Frame("unconfirmed")
    if state in ("idle", "fault", "stopping", "preflight", "interrupted") or (
            not sim and state == "stopped"):
        return Frame(state)
    if state not in ("completed", "running", "stopped"):
        return Frame("unconfirmed")
    valve = _port(status.get("valvePort"))
    piston = status.get("pumpPositionUl")
    if not _bounded(capacity, 1e6) or capacity == 0 or not _bounded(piston, capacity):
        piston = None
    if state != "running":
        return Frame(state, 0, valve, None, piston)
    phase, motion = status.get("phase"), status.get("motion")
    target = _port(status.get("motionPort"))
    if not sim:
        if not _bounded(status.get("pumpAgeSeconds"), MAX_VISUAL_AGE):
            piston = None
        if not _bounded(status.get("valveAgeSeconds"), MAX_VISUAL_AGE):
            valve = None
    if status.get("checkpoint") or phase == "checkpoint":
        return Frame("checkpoint", 0, valve, None, piston)
    if status.get("paused") or phase == "paused":
        return Frame("paused", 0, valve, None, piston)
    if pulse_summary(status, speed) is not None:
        return Frame("pulse_summary", 0, valve, None, piston)
    if phase in ("pulse_off", "wait"):
        return Frame(phase, 0, valve, None, piston)
    if motion == "select" or phase == "select":
        return Frame("select", 0, valve, target, piston)
    if status.get("error") or status.get("faultDevice"):
        return Frame("unconfirmed")
    if motion not in ("aspirate", "dispense") or not (target and valve) or piston is None:
        return Frame("unconfirmed", 0, valve, target, piston)
    if target != valve:
        return Frame("mismatch", 0, valve, target, piston)
    return Frame(motion, 1 if motion == "aspirate" else -1, valve, target, piston)
