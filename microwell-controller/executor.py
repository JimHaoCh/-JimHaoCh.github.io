"""Finite-volume RS485 execution with explicit intermittent low-flow dosing.

Position readback is not a flow measurement. There is no command replay, automatic
homing, refill inside a dose, or catch-up burst when communication runs late.
"""
from __future__ import annotations

from copy import deepcopy
from contextlib import contextmanager
from datetime import datetime, timezone
import math
import threading
import time
import uuid

import hardware
from modbus import RTUClient
from power_guard import PowerGuard
from run_record import RunRecord, encoded, validate_run_id

ACTIVE = {"preflight", "running", "stopping"}
MONITOR_INTERVAL = 0.5
RECOVERY_NOTICE = "A previous hardware run was interrupted. Verify both devices before restarting."
STORAGE_ERROR = "The recovery record could not be updated. Check local storage."
WARNING = "Below 60 µL/min, delivery is pulsed and may be unstable. The set rate is a time average."
PRIME_WARNING = "Priming uses P8 only for discharge. Check P1 manually before infusion."
PRIME_COMPLETE = "Priming strokes completed. Check for air and prime P1 manually before infusion."
PRIME_ACKS = {"primeRouting", "primeZero", "primeWaste"}
PRIME_FIELDS = {"id", "type", "sourcePort", "wastePort", "volumeUl", "strokeUl", "flowUlMin"}


def _prime_notice(project, text):
    inlets = sorted(p["id"] for p in project["ports"] if p["role"] == "chip")
    return text.replace("P1", " / ".join(f"P{i}" for i in inlets) or "the chip inlet")


class ExecutionError(Exception):
    pass


class Cancelled(ExecutionError):
    pass


def number(value, name, minimum=0, maximum=None, whole=False):
    try:
        valid = not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(value)
    except OverflowError:
        valid = False
    if not valid:
        raise ValueError(f"{name} must be a finite number.")
    if value < minimum or (maximum is not None and value > maximum):
        raise ValueError(f"{name} is outside the allowed range.")
    if whole and int(value) != value:
        raise ValueError(f"{name} must be a whole number. Hardware volume registers use whole µL; values are not rounded automatically.")
    return int(value) if whole else float(value)


def register_rate(value, name):
    rate = number(value, name, 60, 120)
    if rate not in (60, 120):
        raise ValueError(f"{name} must be 60 or 120 µL/min in this hardware release.")
    return rate


def validate_connection(config, wiring=None):
    if not isinstance(config, dict):
        raise ValueError("Specify a serial port for both devices.")
    for device in ("pump", "valve"):
        entry = config.get(device)
        if not isinstance(entry, dict) or not isinstance(entry.get("port"), str) or not entry["port"].strip():
            raise ValueError("Specify a serial port for both devices.")
        # Construction validates connection parameters without opening a port.
        RTUClient(entry["port"], entry.get("address"), entry.get("baudrate", 9600))
    pump, valve = config["pump"], config["valve"]
    same = pump["port"].strip().casefold() == valve["port"].strip().casefold()
    if wiring not in (None, "isolated", "shared"):
        raise ValueError("Select the current RS485 wiring arrangement first.")
    if same and (wiring == "isolated" or config.get("usbPairing") is not None):
        raise ValueError("Select two different serial ports for the USB adapters.")
    if wiring == "shared" and not same:
        raise ValueError("A shared bus requires the same serial port and baud rate, with different device addresses.")
    if same and (pump["address"] == valve["address"] or pump.get("baudrate", 9600) != valve.get("baudrate", 9600)):
        raise ValueError("Pump and valve on a shared bus must use different addresses and the same baud rate.")


def _validate_prime(step, ports, capacity):
    def whole(value, minimum, maximum):
        return type(value) in (int, float) and minimum <= value <= maximum and value == int(value)

    if set(step) != PRIME_FIELDS:
        raise ValueError("The priming step has missing or unexpected fields.")
    if not step["id"].strip() or len(step["id"]) > 128:
        raise ValueError("A step ID is invalid or duplicated.")
    source = step["sourcePort"]
    if (not whole(source, 2, 7) or ports[source]["role"] not in ("reagent", "wash")
            or step["wastePort"] != 8 or ports[8]["role"] != "waste"):
        raise ValueError("Use a reagent or wash source at P2–P7 and waste at P8 for priming.")
    if not whole(step["strokeUl"], 1, capacity):
        raise ValueError("Priming stroke must be a positive whole number of µL within usable capacity.")
    stroke = int(step["strokeUl"])
    if not whole(step["volumeUl"], 1, 100 * stroke):
        raise ValueError("Priming total must be a positive whole number of µL within 100 strokes.")
    if step["flowUlMin"] not in (60, 120):
        raise ValueError("Priming rate must be 60 or 120 µL/min.")


def _prime_strokes(step):
    """Derive the exact stroke sequence from the validated totals on the server."""
    total, stroke = int(step["volumeUl"]), int(step["strokeUl"])
    return tuple(min(stroke, total - offset) for offset in range(0, total, stroke))


def _fits_text(text, limit):
    # HTML input maxlength and JS string lengths count UTF-16 code units.
    return isinstance(text, str) and len(text.encode("utf-16-le")) <= 2 * limit


def _validate_tubing(tubing):
    """Mirror the planner's geometry checks. Never derive a command from tubing."""
    ports = {str(pid) for pid in range(1, 9)}
    if (not isinstance(tubing, dict) or not isinstance(tubing.get("portsCm"), dict)
            or not tubing["portsCm"].keys() <= ports):
        raise ValueError("Tubing settings must include a port length map for P1–P8.")
    overrides = tubing.get("portsDiameterMm", {})
    if not isinstance(overrides, dict) or not overrides.keys() <= ports:
        raise ValueError("Tubing diameter overrides must use physical ports P1–P8.")
    range_error = "Tubing volume is outside the supported numeric range."

    def per_cm(diameter):
        invalid = "Tubing inner diameter must be a positive number in mm."
        try:
            radius = number(diameter, "Diameter") / 2
        except ValueError:
            raise ValueError(invalid) from None
        if diameter == 0:
            raise ValueError(invalid)
        result = math.pi * (radius * radius) * 10
        if not math.isfinite(result) or result <= 0:
            raise ValueError(range_error)
        return result

    def volume(length, ul_per_cm):
        if length is None:
            return 0.0  # Unknown lengths do not contribute to this range check.
        try:
            cm = number(length, "Length")
        except ValueError:
            raise ValueError("Tubing lengths must be nonnegative numbers in cm or blank.") from None
        result = cm * ul_per_cm
        if not math.isfinite(result) or (cm > 0 and result == 0):
            raise ValueError(range_error)
        return result

    default = per_cm(tubing.get("innerDiameterMm"))
    common_diameter = tubing.get("commonDiameterMm")
    common = volume(tubing.get("commonCm"), default if common_diameter is None else per_cm(common_diameter))
    # Include unused ports and overrides whose lengths have not been entered yet.
    by_port = {pid: per_cm(d) for pid, d in overrides.items() if d is not None}
    branches = [volume(cm, by_port.get(pid, default)) for pid, cm in tubing["portsCm"].items()]
    largest, second = sorted(branches + [0.0, 0.0], reverse=True)[:2]
    if not math.isfinite(largest + common + second):
        raise ValueError(range_error)


def _validate_inventory(inventory, ports, required):
    """Check only known balances for this job. Never mutate the saved estimates."""
    fields = {"name", "role", "availableUl", "reserveUl"}
    invalid = "Invalid inventory settings."
    if not isinstance(inventory, dict) or not inventory.keys() <= {str(pid) for pid in ports}:
        raise ValueError(invalid)
    for key, row in inventory.items():
        if (not isinstance(row, dict) or row.keys() != fields
                or not _fits_text(row["name"], 64) or not row["name"].strip()
                or row["role"] not in ("reagent", "wash", "waste")
                or (row["role"] == "waste" and row["reserveUl"] is not None)):
            raise ValueError(invalid)
        available, reserve = row["availableUl"], row["reserveUl"]
        for value in (available, reserve):
            if value is not None and (type(value) not in (int, float) or not 0 <= value <= 2**53 - 1):
                raise ValueError(invalid)
        pid = int(key)
        port = ports[pid]
        if row["name"] != port["name"] or row["role"] != port["role"]:
            continue  # A different fluid or container may now be connected.
        if available is None or not required[pid]:
            continue
        if available - (reserve or 0) < required[pid]:
            if port["role"] == "waste":
                raise ValueError(f"Insufficient waste capacity at P{pid}.")
            raise ValueError(f"Insufficient usable volume at P{pid}.")


def validate_project(project, acknowledgements):
    """Server-side validation; never accepts client-supplied hardware commands."""
    if not isinstance(project, dict) or project.get("format") != "microwell-workflow" or type(project.get("version")) is not int or project["version"] != 1:
        raise ValueError("This protocol format is not supported.")
    if "experiment" in project:
        experiment = project["experiment"]
        limits = {"id": 64, "chipId": 64, "operator": 64, "notes": 500}
        if (not isinstance(experiment, dict) or experiment.keys() != limits.keys()
                or any(not _fits_text(experiment[key], limit)
                       for key, limit in limits.items()) or not experiment["id"].strip()):
            raise ValueError("Invalid experiment details.")
    steps = project.get("steps")
    if not isinstance(steps, list) or not 1 <= len(steps) <= 500:
        raise ValueError("A protocol must contain 1–500 steps.")
    if any(isinstance(step, dict) and step.get("type") == "prime" for step in steps):
        if len(steps) != 1:
            raise ValueError("Run priming separately from the protocol.")
        if (not isinstance(acknowledgements, dict) or set(acknowledgements) != PRIME_ACKS
                or any(value is not True for value in acknowledgements.values())):
            raise ValueError("Confirm the priming route, pump zero position and waste outlet before starting.")
    elif (not isinstance(acknowledgements, dict) or not PRIME_ACKS.isdisjoint(acknowledgements)
          or any(acknowledgements.get(k) is not True for k in ("routing", "primed", "pulsed"))):
        raise ValueError("Confirm all three conditions: port routing and outlets, zero position and line priming, and pulsed delivery with line displacement.")
    config = project.get("hardware")
    if not isinstance(config, dict) or config.get("capacityUl") != 250:
        raise ValueError("Only this 250 µL device configuration is supported.")
    capacity = number(config.get("usableCapacityUl"), "Usable capacity", 0.000001, 250)
    validate_connection(config)
    if "tubing" in config:
        _validate_tubing(config["tubing"])
    entries = project.get("ports")
    if not isinstance(entries, list) or len(entries) != 8:
        raise ValueError("All eight physical ports are required.")
    ports, names = {}, set()
    for entry in entries:
        if not isinstance(entry, dict):
            raise ValueError("The port data format is invalid.")
        pid = number(entry.get("id"), "Port ID", 1, 8, whole=True)
        if pid in ports or entry.get("role") not in ("reagent", "wash", "chip", "waste", "unused"):
            raise ValueError("A port ID is duplicated or its role is invalid.")
        name = entry.get("name")
        if not isinstance(name, str) or len(name) > 64:
            raise ValueError("Port names must be text with at most 64 characters.")
        if entry["role"] != "unused":
            import unicodedata
            key = unicodedata.normalize("NFKC", name.strip()).casefold()
            if not key or key in names:
                raise ValueError("Every active port must have a unique name.")
            names.add(key)
        ports[pid] = entry
    ids, expanded = set(), 0
    # Each port has a single validated role. Sources consume liquid, while
    # waste ports consume headroom only on direct discharges, never via chip.
    required = {pid: 0 for pid in ports}

    def ref(step, key, role):
        pid = number(step.get(key), key, 1, 8, whole=True)
        if ports[pid]["role"] != role:
            raise ValueError(f"The role of P{pid} does not match this step.")

    def volume(value, label, allow_zero=False):
        return number(value, label, 0 if allow_zero else 1, capacity, whole=True)

    for step in steps:
        if not isinstance(step, dict) or not isinstance(step.get("id"), str) or not step["id"] or step["id"] in ids:
            raise ValueError("A step ID is invalid or duplicated.")
        ids.add(step["id"])
        if step.get("type") == "prime":
            _validate_prime(step, ports, capacity)
            required[step["sourcePort"]] += int(step["volumeUl"])
            required[8] += int(step["volumeUl"])
            expanded += 4 * len(_prime_strokes(step))
        elif step.get("type") == "infuse":
            ref(step, "sourcePort", "reagent"); ref(step, "chipPort", "chip")
            dose = volume(step.get("volumeUl"), "Target volume")
            transition = volume(step.get("transitionUl"), "Line displacement", True)
            if dose + transition > capacity:
                raise ValueError("Target volume plus line displacement exceeds usable capacity. Refilling within a step is not supported.")
            flow = number(step.get("flowUlMin"), "Average flow rate", 1, 120)
            if flow >= 60:
                register_rate(flow, "Continuous delivery rate")
            number(step.get("pulseVolumeUl", 1), "Pulse volume", 1, 250, whole=True)
            register_rate(step.get("aspirateFlowUlMin"), "Aspiration rate")
            conditioning = volume(step.get("conditioningUl", 0), "Reagent conditioning volume", True)
            cycles = number(step.get("conditioningCycles", 0), "Reagent conditioning cycles", 0, 100, whole=True)
            if bool(conditioning) != bool(cycles):
                raise ValueError("Reagent conditioning volume and cycles must both be zero, or both be greater than zero.")
            if cycles:
                ref(step, "wastePort", "waste")
                required[step["wastePort"]] += conditioning * cycles
            required[step["sourcePort"]] += dose + transition + conditioning * cycles
            expanded += 4 + cycles * 4
        elif step.get("type") == "wash":
            ref(step, "washPort", "wash"); ref(step, "wastePort", "waste")
            wash = volume(step.get("volumeUl"), "Wash volume")
            cycles = number(step.get("cycles"), "Wash cycles", 1, 100, whole=True)
            register_rate(step.get("flowUlMin"), "Wash discharge rate")
            register_rate(step.get("aspirateFlowUlMin"), "Wash aspiration rate")
            required[step["washPort"]] += wash * cycles
            required[step["wastePort"]] += wash * cycles
            expanded += cycles * 4
        elif step.get("type") == "checkpoint":
            if (set(step) != {"id", "type", "label"} or not step["id"].strip() or not _fits_text(step["id"], 128)
                    or not _fits_text(step["label"], 120) or not step["label"].strip()):
                raise ValueError("Invalid manual checkpoint.")
            expanded += 1
        elif step.get("type") == "wait":
            number(step.get("durationSec"), "Wait duration in seconds", 0, 604800)
            expanded += 1
        else:
            raise ValueError("Unknown step type.")
    if expanded > 10000:
        raise ValueError("The expanded protocol contains too many actions.")
    if "inventory" in project:
        _validate_inventory(project["inventory"], ports, required)
    # Reject non-UTF8 or non-finite data before it reaches the control worker.
    encoded([project, acknowledgements])
    return deepcopy(project)


class SerialDriver:
    def __init__(self, config):
        self.config = config
        self._usb_checked = None

    def _check_pairing(self, *, periodic=False):
        # Limit enumeration overhead on frequent position reads. Writes never
        # use a cached check, even when the RTU type and address still match.
        if "usbPairing" not in self.config:
            return
        if periodic and self._usb_checked is not None and time.monotonic() - self._usb_checked < MONITOR_INTERVAL:
            return
        hardware.verify_pairing(self.config)
        self._usb_checked = time.monotonic()

    def _guard_write(self, check_cancel):
        # Avoid waiting for USB enumeration on cancellation. Also catch a
        # request that arrived while the OS was enumerating adapters.
        if "usbPairing" in self.config:
            if check_cancel is not None:
                check_cancel()
            self._check_pairing()
        if check_cancel is not None:
            check_cancel()

    @contextmanager
    def client(self, device):
        d = self.config[device]
        try:
            with RTUClient(d["port"], d["address"], d.get("baudrate", 9600)) as bus:
                yield bus
        except (hardware.HardwareError, ExecutionError) as exc:
            exc.device = getattr(exc, "device", device)
            raise

    def _check_identity(self, bus, device):
        address, _, kind, _, error = bus.read_registers(0x001B, 5)
        match = kind >> 8 == 2 if device == "pump" else kind == 8
        if address != self.config[device]["address"] or not match:
            raise ExecutionError(device + " address or type mismatch. Check the USB adapters.")
        if error:
            raise ExecutionError(f"{device} error register: 0x{error:04X}.")

    def identify(self):
        self._check_pairing()
        for device in ("pump", "valve"):
            with self.client(device) as bus:
                self._check_identity(bus, device)

    def state(self, device):
        with self.client(device) as bus:
            current, target = bus.read_registers(0x0003 if device == "pump" else 0x0001, 2)
            self._check_identity(bus, device)
            self._check_pairing(periodic=True)
        return current, target

    def select(self, port, check_cancel=None):
        port = number(port, "Valve port ID", 1, 8, whole=True)
        with self.client("valve") as bus:
            self._check_identity(bus, "valve")
            self._guard_write(check_cancel)
            bus.write_register(0x0002, port)

    def move(self, target, rate, check_cancel=None):
        target = number(target, "Pump target position", 0, 250, whole=True)
        register_rate(rate, "Instantaneous pump rate")
        with self.client("pump") as bus:
            self._check_identity(bus, "pump")
            self._guard_write(check_cancel)
            bus.write_register(0x0007, int(rate // 60))
            # A STOP request received while the speed transaction was in flight
            # must prevent the independent target-position write.
            self._guard_write(check_cancel)
            bus.write_register(0x0004, target)

    def stop(self):
        d = self.config["pump"]
        return hardware.stop_pump(d["port"], d["address"], d.get("baudrate", 9600),
                                  usb_pairing=self.config.get("usbPairing"))


def connection_details(config):
    """Compare only the two serial endpoints and the recorded USB binding."""
    return deepcopy({k: config[k] for k in ("pump", "valve", "usbPairing") if k in config})


def utc_time():
    return datetime.now(timezone.utc).isoformat()


class Runner:
    def __init__(self, driver_factory=SerialDriver, clock=time.monotonic, storage=None, app_version=None):
        self.driver_factory, self.clock = driver_factory, clock
        self.lock = threading.RLock()
        self.cancel = threading.Event()
        self.app_version = app_version
        self.checkpoint_confirmed = threading.Event()
        self.thread = None
        self.started = 0
        self.power = None
        self.record = RunRecord(storage) if storage is not None else None
        self.last_read = {}
        self.status = self.idle_status()
        if self.record and self.record.marker.exists():
            self._load_interruption()

    def _load_interruption(self):
        # The last recorded positions are historical. A launcher restart does
        # not verify a device, restore a job, or start a motion.
        self.status = self.idle_status()
        self.last_read.clear()
        self.status.update(state="fault", restarted=True, recoveryRequired=True,
                           error=RECOVERY_NOTICE, archiveState="incomplete")
        try:
            marker = self.record.marker.read_bytes()
            self._interrupted_marker = marker
            interrupted_id = marker.decode("ascii").strip()
            validate_run_id(interrupted_id)
            self.status.update(runId=interrupted_id, mode="hardware-position-derived")
            self.status.update(self.record.read_interruption(interrupted_id))
            self.status["interruptedConnection"] = self.record.read_connection(interrupted_id)
        except (OSError, ValueError):
            pass  # Older or damaged markers must still block the next run.

    @staticmethod
    def idle_status():
        return {"state": "idle", "events": [], "physicalStopConfirmed": False,
                "checkpoint": None, "archiveState": "unavailable",
                "motion": None, "motionPort": None, "lastDispense": None,
                "recoveryRequired": False, "sleepProtected": False}

    def snapshot(self):
        with self.lock:
            result = deepcopy(self.status)
            now = self.clock()
            for device in ("pump", "valve"):
                last = self.last_read.get(device)
                result[device + "AgeSeconds"] = None if last is None else max(0, now - last)
            if result["state"] in ACTIVE:
                result["elapsedSeconds"] = max(0, now - self.started)
            return result

    def update(self, **values):
        with self.lock:
            self.status.update(values)

    def event(self, message, **values):
        with self.lock:
            entry = {"time": datetime.now(timezone.utc).isoformat(), "elapsedSeconds": self.clock() - self.started, "message": message, **values}
            self.status["events"].append(entry)
            if len(self.status["events"]) > 1000:
                self.status["events"].pop(0)
                self.status["eventsTruncated"] = True
        if self.record:
            try:
                self.record.append(entry)
            except OSError:
                # A log failure during fault handling must not mask STOP results.
                self.update(storageError=STORAGE_ERROR)

    def archive(self, run_id):
        validate_run_id(run_id)
        with self.lock:
            if self.record is None or self.status["state"] in ACTIVE:
                raise ExecutionError("The run archive is unavailable.")
        try:
            return self.record.read(run_id)
        except (OSError, ValueError) as exc:
            raise ExecutionError("The run archive is unavailable.") from exc

    def _acquire(self):
        if not self.record:
            return
        try:
            self.record.acquire()
        except BlockingIOError as exc:
            raise ExecutionError("The serial adapter is being used by another run.") from exc
        except OSError as exc:
            raise ExecutionError(STORAGE_ERROR) from exc

    def _release(self):
        if self.record:
            try:
                self.record.release()
            except OSError:
                self.update(storageError=STORAGE_ERROR)

    def _require_inactive(self):
        if self.status["state"] in ACTIVE or (self.thread is not None and self.thread.is_alive()):
            raise ExecutionError("A hardware run is already active.")

    def recover(self, config, wiring, confirmed, *, connection_confirmed=False):
        """Only release the same interruption after two fresh read-only checks."""
        if confirmed is not True:
            raise ValueError("Confirm physical stop, routing and zero position before recovery.")
        validate_connection(config, wiring)
        with self.lock:
            self._require_inactive()
            if not self.status.get("recoveryRequired"):
                raise ExecutionError("No interrupted run requires recovery.")
            self._acquire()
            try:
                run_id = self.status.get("runId")
                if self.record:
                    marker = self.record.marker.read_bytes()
                    expected_marker = (run_id.encode("ascii") if run_id else
                                       getattr(self, "_interrupted_marker", None))
                    if (marker.strip() if run_id else marker) != expected_marker:
                        raise ExecutionError("The interrupted run has changed. Refresh hardware status before recovery.")
                original = self.status.get("interruptedConnection")
                proposed = connection_details(config)
                changed = original is not None and original != proposed
                evidence = {"connection": proposed, "wiring": wiring, "operatorConfirmed": True,
                            "originalAvailable": original is not None, "connectionChanged": changed,
                            "changeConfirmed": connection_confirmed is True}

                def audit(kind, **details):
                    if self.record and run_id:
                        self.record.record_recovery(run_id, {"time": utc_time(), "kind": kind,
                                                             **evidence, **details})

                try:
                    if original and original.get("usbPairing") and not proposed.get("usbPairing"):
                        raise ExecutionError("Pair both USB adapters again before recovery.")
                    if changed and connection_confirmed is not True:
                        raise ExecutionError("Connections changed. Verify both devices before unlocking.")
                    driver = self.driver_factory(config)
                    driver.identify()
                    expected = None
                    for attempt in range(2):
                        if attempt:
                            time.sleep(0.06)
                        if driver.state("pump") != (0, 0):
                            raise ExecutionError("Both current and target pump positions must be 0 µL before starting. Complete fluid-path preparation and zeroing first.")
                        current, target = driver.state("valve")
                        if current != target or not 1 <= current <= 8 or (expected is not None and expected != current):
                            raise ExecutionError("The initial valve position has not been confirmed.")
                        expected = current
                    if isinstance(driver, SerialDriver):
                        hardware.verify_pairing(config)
                except Exception as exc:
                    audit("recovery_failed", error=str(exc))
                    raise
                # This records successful checks, not the physical stop or a
                # completed job. Leave the marker intact on any storage failure.
                audit("recovery_verified", pumpPositionUl=0, valvePort=expected)
                if self.record:
                    self.record.complete()
                self.last_read.clear()
                self.status = self.idle_status()
                return self.snapshot()
            except OSError as exc:
                raise ExecutionError(STORAGE_ERROR) from exc
            finally:
                self._release()

    def start(self, project, acknowledgements):
        candidate = validate_project(project, acknowledgements)
        first = candidate["steps"][0]
        strokes = _prime_strokes(first) if first["type"] == "prime" else ()
        with self.lock:
            self._require_inactive()
            if not self.status.get("recoveryRequired") and self.record and self.record.marker.exists():
                self._load_interruption()
            if self.status.get("recoveryRequired"):
                raise ExecutionError("Recovery is required before starting another run.")
            self.last_read.clear()
            self.cancel.clear()
            self.started = self.clock()
            self.status = {"state": "preflight", "runId": str(uuid.uuid4()), "stepId": None,
                           "startedAt": datetime.now(timezone.utc).isoformat(), "checkpoint": None,
                           "archiveState": "pending" if self.record else "unavailable",
                           "action": "Checking devices and initial positions", "phase": "preflight", "elapsedSeconds": 0,
                           "valvePort": None, "pumpPositionUl": None, "formalVolumeUl": 0,
                           "motion": None, "motionPort": None, "lastDispense": None,
                           "displacedVolumeUl": 0, "pulseIndex": 0, "warning": _prime_notice(candidate, PRIME_WARNING) if strokes else WARNING,
                           "error": None, "stopAcknowledged": None, "physicalStopConfirmed": False,
                           "recoveryRequired": False, "sleepProtected": False,
                           "projectSnapshot": candidate, "events": [], "mode": "hardware-position-derived"}
            if strokes:
                self.status.update(primeIndex=1, primeCount=len(strokes), primeStrokeUl=strokes[0], primeDischargedUl=0)
            self.thread = threading.Thread(target=self._execute, args=(candidate, strokes, deepcopy(acknowledgements)), daemon=True)
            try:
                self.thread.start()
            except Exception as exc:
                self.thread = None
                self.status.update(state="fault", archiveState="unavailable", action="Could not start the execution thread. No device commands were sent.", error=str(exc))
                raise ExecutionError("Could not start the hardware execution thread.") from exc
            return deepcopy(self.status)

    def confirm(self, run_id, step_id):
        """Consume the one pending manual gate. No serial work on request threads."""
        with self.lock:
            pending = self.status.get("checkpoint")
            if (self.status["state"] != "running" or self.cancel.is_set() or not pending
                    or self.status["runId"] != run_id or pending["stepId"] != step_id):
                raise ExecutionError("The checkpoint is no longer waiting. Refresh hardware status.")
            self.status.update(checkpoint=None, action="Manual checkpoint confirmed.")
            self.event("Manual checkpoint confirmed.", kind="checkpoint_confirmed",
                       stepId=step_id, label=pending["label"])
            if self.status.get("storageError"):
                raise ExecutionError(STORAGE_ERROR)
            self.checkpoint_confirmed.set()
            return self.snapshot()

    def stop(self):
        with self.lock:
            if self.status["state"] in ACTIVE:
                self.cancel.set()
                self.status.setdefault("stopRequestedAt", utc_time())
                self.status.setdefault("interruptedMotion", self.status.get("motion"))
                self.status.setdefault("interruptedPort", self.status.get("motionPort"))
                self.status.update(state="stopping", motion=None, motionPort=None, checkpoint=None)
                self.status["action"] = "Stop requested; awaiting the STOP result"
            return deepcopy(self.status)

    def shutdown(self, timeout=5):
        """Cancel on server exit, then wait boundedly for the single STOP path.

        A timeout does not prove physical stopping. There is no restart or
        automatic resumption when the server is opened again.
        """
        self.stop()
        with self.lock:
            worker = self.thread
        if worker is not None and worker is not threading.current_thread():
            worker.join(max(0, timeout))
        return self.snapshot()

    def check_cancel(self):
        if self.cancel.is_set():
            raise Cancelled("Stopped by the user. Incomplete steps will not resume automatically.")
        if self.power:
            self.power.check()
        if self.status.get("storageError"):
            raise ExecutionError(STORAGE_ERROR)

    def wait(self, seconds):
        if self.cancel.wait(max(0, seconds)):
            self.check_cancel()

    def _summary(self, state, elapsed):
        fields = ("stepId", "pumpPositionUl", "valvePort", "formalVolumeUl", "displacedVolumeUl",
                  "primeDischargedUl", "stopAcknowledged", "physicalStopConfirmed", "error",
                  "stopRequestedAt", "stopResultAt", "stopAttempted", "stopWritePrevented", "stopError", "faultDevice",
                  "interruptedMotion", "interruptedPort", "phase", "lastCompletedStepId")
        return {"state": state, "elapsedSeconds": elapsed, "endedAt": datetime.now(timezone.utc).isoformat(),
                **{key: self.status[key] for key in fields if key in self.status}}

    def _execute(self, project, prime_strokes, acknowledgements):
        driver = None
        motion_attempted = False
        armed = False
        valve_port = None
        position = 0
        dose_before, displaced_before = 0, 0
        names = {p["id"]: p["name"] for p in project["ports"]}

        def label(pid):
            return f"P{pid} · {names[pid]}"

        def read_state(device):
            self.check_cancel()
            try:
                current, target = driver.state(device)
            except (hardware.HardwareError, OSError, ExecutionError) as exc:
                exc.device = getattr(exc, "device", device)
                raise
            self.check_cancel()
            with self.lock:
                self.last_read[device] = self.clock()
                if device == "pump":
                    self.status["pumpPositionUl"] = current
                else:
                    self.status["valvePort"] = current if 1 <= current <= 8 else None
            return current, target

        def check_valve():
            if read_state("valve") != (valve_port, valve_port):
                self.update(faultDevice="valve")
                raise ExecutionError("The valve position changed or could not be verified. Further actions were cancelled.")

        def hold(seconds):
            # Include monitoring overhead in the existing wait, never queue a
            # second pump command to compensate for a late transaction.
            deadline = self.clock() + seconds
            while True:
                remaining = deadline - self.clock()
                if remaining <= 0:
                    break
                if remaining <= MONITOR_INTERVAL:
                    self.wait(remaining)
                    self.check_cancel()
                    return
                self.wait(MONITOR_INTERVAL)
                if read_state("pump") != (position, position):
                    self.update(faultDevice="pump")
                    raise ExecutionError("The pump position changed while waiting. Further actions were cancelled.")
                check_valve()

        def checkpoint(step):
            with self.lock:
                self.check_cancel()
                self.checkpoint_confirmed.clear()
                self.event("Waiting for manual confirmation.", kind="checkpoint_waiting",
                           stepId=step["id"], label=step["label"])
                self.check_cancel()
                self.status.update(phase="checkpoint", action="Waiting for manual confirmation.",
                                   checkpoint={"stepId": step["id"], "label": step["label"]},
                                   motion=None, motionPort=None)
            # There is deliberately no time-based exit. Poll both instruments,
            # apply the same sleep/cancel interlocks as a timed hold, and let
            # the common end-of-step checks verify both again after acceptance.
            while not self.checkpoint_confirmed.is_set():
                self.wait(MONITOR_INTERVAL)
                if read_state("pump") != (position, position):
                    self.update(faultDevice="pump")
                    raise ExecutionError("The pump position changed while waiting. Further actions were cancelled.")
                check_valve()

        def stable(device, target, timeout, progress=None, monitor_valve=False):
            deadline, count = self.clock() + timeout, 0
            previous = position
            while True:
                current, commanded = read_state(device)
                if device == "pump":
                    # A lost target or a reversing stroke must not be counted
                    # as volume delivered. Keep the raw reading for diagnosis.
                    if commanded != target or not min(previous, target) <= current <= max(previous, target):
                        self.update(faultDevice=device)
                        raise ExecutionError("Unexpected pump target or direction. Volume updates were suspended.")
                    previous = current
                if monitor_valve and self.clock() - self.last_read["valve"] >= MONITOR_INTERVAL:
                    check_valve()
                if progress and current != target:
                    progress(current)
                if current == target and commanded == target:
                    count += 1
                    if count >= 2:
                        if monitor_valve:
                            check_valve()
                        if progress:
                            progress(current)
                        return
                else:
                    count = 0
                if self.clock() >= deadline:
                    self.update(faultDevice=device)
                    raise ExecutionError(device + " did not report the target position before the timeout. Further actions were cancelled.")
                self.wait(0.06)

        def describe_motion(motion, port, **values):
            # Report the command being verified, never infer flow from a port
            # readback. A concurrent stop must not re-enable the route display.
            with self.lock:
                self.check_cancel()
                self.status.update(motion=motion, motionPort=port, **values)
                self.event("Planned motion. Completion requires readback.", kind="motion_intent",
                           motion=motion, portId=port, stepId=self.status["stepId"],
                           phase=self.status["phase"], pumpPositionUl=self.status["pumpPositionUl"],
                           valvePort=self.status["valvePort"])
                self.check_cancel()

        def select(pid):
            nonlocal valve_port
            self.check_cancel()
            # Pump may not be moved during a valve transition.
            stable("pump", position, 3)
            describe_motion("select", pid, action="Select " + label(pid), phase="prime" if prime_strokes else "select")
            current, target = read_state("valve")
            self.check_cancel()
            if current != pid or target != pid:
                driver.select(pid, check_cancel=self.check_cancel)
            stable("valve", pid, 8)
            valve_port = pid
            self.update(motion=None, motionPort=None)
            self.event("Valve position readback matched: " + label(pid), portId=pid)

        def move(target, rate, progress=None):
            nonlocal position, motion_attempted
            self.check_cancel()
            current, pending = read_state("pump")
            self.check_cancel()
            if current != position or pending != position:
                self.update(faultDevice="pump")
                raise ExecutionError("Pump position does not match the expected position. The next move was not started.")
            check_valve()
            describe_motion("aspirate" if target > position else "dispense", valve_port)
            motion_attempted = True  # A failed write may nevertheless have reached the device.
            driver.move(target, rate, check_cancel=self.check_cancel)
            stable("pump", target, abs(target - position) / rate * 60 + 8, progress, monitor_valve=True)
            position = target
            self.update(motion=None, motionPort=None)

        def transfer(source, waste, volume, intake, output, phase):
            select(source)
            self.update(action="Aspirate from " + label(source), phase=phase)
            move(volume, intake)
            select(waste)
            self.update(action="Dispense to " + label(waste), phase=phase)
            move(0, output)
            # This records a verified stroke destination, never a liquid sensor value.
            self.update(lastDispense={"stepId": self.status["stepId"], "phase": phase,
                                      "sourcePort": source, "portId": waste})

        def rinse(source, waste, volume, intake, output, cycles, phase):
            for cycle in range(cycles):
                transfer(source, waste, volume, intake, output, phase)
                self.event(f"{phase} cycle {cycle + 1} completed", volumeUl=volume, portId=waste)

        def prime(step):
            source, waste, rate = int(step["sourcePort"]), int(step["wastePort"]), step["flowUlMin"]
            discharged = 0
            for index, amount in enumerate(prime_strokes, start=1):
                self.check_cancel()
                self.update(phase="prime", primeIndex=index, primeStrokeUl=amount)
                transfer(source, waste, amount, rate, rate, "prime")
                # Count only complete, position-confirmed returns to zero.
                # The liquid/air fraction cannot be inferred from displacement.
                discharged += amount
                self.update(primeDischargedUl=discharged)
                self.event("Priming stroke completed (position readback).", stepId=step["id"], phase="prime",
                           sourcePort=source, portId=waste, volumeUl=amount, primeIndex=index,
                           primeCount=len(prime_strokes), primeStrokeUl=amount, primeDischargedUl=discharged)

        try:
            self._acquire()
            if self.record and self.record.marker.exists():
                with self.lock:
                    self._load_interruption()
                return
            if self.record:
                try:
                    self.record.prepare({"format": "microwell-run-archive", "version": 1,
                                         "appVersion": self.app_version, "runId": self.status["runId"],
                                         "startedAt": self.status["startedAt"], "mode": self.status["mode"],
                                         "projectSnapshot": project, "acknowledgements": acknowledgements})
                except OSError as exc:
                    raise ExecutionError(STORAGE_ERROR) from exc
            self.power = PowerGuard()
            self.update(sleepProtected=self.power.start())
            self.check_cancel()
            driver = self.driver_factory(project["hardware"])
            self.check_cancel()
            driver.identify()
            self.check_cancel()
            # No automatic Home; the operator prepares and verifies the empty position.
            if read_state("pump") != (0, 0):
                raise ExecutionError("Both current and target pump positions must be 0 µL before starting. Complete fluid-path preparation and zeroing first.")
            stable("pump", 0, 3)
            vc, vt = read_state("valve")
            if vc != vt or not 1 <= vc <= 8:
                raise ExecutionError("The initial valve position has not been confirmed.")
            stable("valve", vc, 3)
            valve_port = vc
            if self.record:
                try:
                    self.record.begin(self.status["runId"])
                except OSError as exc:
                    armed = self.record.marker.exists()
                    raise ExecutionError(STORAGE_ERROR) from exc
            armed = True
            with self.lock:
                self.check_cancel()
                self.status["state"] = "running"
            self.event("Hardware run started. Displayed volumes are position-derived estimates, not flow sensor measurements.")
            for step in project["steps"]:
                self.check_cancel()
                self.update(stepId=step["id"], pulseIndex=0, deliveryStage=None)
                if step["type"] == "prime":
                    prime(step)
                elif step["type"] == "checkpoint":
                    checkpoint(step)
                elif step["type"] == "wait":
                    self.update(action=step.get("label", "Wait"), phase="wait")
                    hold(step["durationSec"])
                elif step["type"] == "wash":
                    rinse(step["washPort"], step["wastePort"], int(step["volumeUl"]), step["aspirateFlowUlMin"], step["flowUlMin"], int(step["cycles"]), "wash")
                else:
                    if step.get("conditioningCycles", 0):
                        rinse(step["sourcePort"], step["wastePort"], int(step["conditioningUl"]), step["aspirateFlowUlMin"], step["aspirateFlowUlMin"], int(step["conditioningCycles"]), "conditioning")
                    total = int(step["volumeUl"] + step["transitionUl"])
                    select(step["sourcePort"])
                    self.update(action="Filling from " + label(step["sourcePort"]), phase="preparation")
                    move(total, step["aspirateFlowUlMin"])
                    select(step["chipPort"])
                    flow, delivered, pulse_index = step["flowUlMin"], 0, 0
                    self.update(deliveryStage="transition" if step["transitionUl"] else "formal")

                    def progress(current):
                        out = max(0, min(total, total - current))
                        self.update(deliveryStage="transition" if out < step["transitionUl"] else "formal",
                                    formalVolumeUl=dose_before + max(0, out - step["transitionUl"]),
                                    displacedVolumeUl=displaced_before + min(step["transitionUl"], out))

                    if flow < 60:
                        while delivered < total:
                            self.check_cancel()
                            amount = min(int(step.get("pulseVolumeUl", 1)), total - delivered)
                            cycle_start = self.clock()
                            pulse_index += 1
                            self.update(action=f"Pulse {pulse_index}: dispense {amount} µL to {label(step['chipPort'])}", phase="pulse_on", pulseIndex=pulse_index)
                            move(total - delivered - amount, 60, progress)
                            delivered += amount
                            period = amount / flow * 60
                            remaining = period - (self.clock() - cycle_start)
                            if remaining < 0:
                                self.event("Communication or motion exceeded the target cycle time. No catch-up pulse was sent; the actual average rate may be lower.", latenessSeconds=-remaining, pulseIndex=pulse_index)
                            self.update(action="Between pulses; no refill", phase="pulse_off")
                            hold(max(0, remaining))
                            self.event("Pulse cycle completed", pulseIndex=pulse_index, commandedVolumeUl=amount, elapsedCycleSeconds=self.clock() - cycle_start)
                    else:
                        self.update(action="Continuous delivery to " + label(step["chipPort"]), phase="delivery")
                        move(0, flow, progress)
                    dose_before += step["volumeUl"]
                    displaced_before += step["transitionUl"]
                if read_state("pump") != (position, position):
                    self.update(faultDevice="pump")
                    raise ExecutionError("The pump position changed while waiting. Further actions were cancelled.")
                check_valve()
                if step["type"] == "infuse":
                    self.update(lastDispense={"stepId": step["id"], "phase": "delivery",
                                              "sourcePort": step["sourcePort"], "portId": step["chipPort"]})
                self.update(lastCompletedStepId=step["id"])
                self.event("Step completed (position readback)", kind="step_completed", stepId=step["id"])
            with self.lock:
                self.check_cancel()
                action = _prime_notice(project, PRIME_COMPLETE) if prime_strokes else "Protocol completed (position readback). Actual delivery still requires verification."
                message = _prime_notice(project, PRIME_COMPLETE) if prime_strokes else "Hardware run completed. Actual flow-rate accuracy has not been verified."
                elapsed = self.clock() - self.started
                if self.record:
                    self.event(message, summary=self._summary("completed", elapsed))
                    self.check_cancel()
                    try:
                        self.record.complete()
                    except OSError as exc:
                        raise ExecutionError(STORAGE_ERROR) from exc
                    self.status["archiveState"] = "complete"
                self.status.update(state="completed", action=action, phase="completed", elapsedSeconds=elapsed)
            if not self.record:
                self.event(message)
        except Exception as exc:
            # Capture context before clearing the live route. Send STOP before
            # any disk I/O and keep the request separate from its outcome.
            with self.lock:
                self.status.setdefault("interruptedMotion", self.status.get("motion"))
                self.status.setdefault("interruptedPort", self.status.get("motionPort"))
                if motion_attempted:
                    self.status.setdefault("stopRequestedAt", utc_time())
                self.update(motion=None, motionPort=None, checkpoint=None,
                            stopAttempted=motion_attempted, state="stopping",
                            interruptedConnection=connection_details(project["hardware"]))
            cancelled = isinstance(exc, Cancelled)
            if hasattr(exc, "device"):
                self.update(faultDevice=exc.device)
            acknowledged = None
            if motion_attempted:
                try:
                    result = driver.stop()
                    acknowledged = bool(result.get("command_acknowledged"))
                    self.update(stopResultAt=utc_time())
                    self.event("One STOP command was acknowledged. Physical stop remains unconfirmed." if acknowledged else
                               "STOP acknowledgement is unconfirmed. The command was not retried; check the devices.")
                except Exception as stop_error:
                    acknowledged = False
                    self.update(stopResultAt=utc_time(), stopError=str(stop_error),
                                stopWritePrevented=getattr(stop_error, "command_may_have_executed", None) is False)
                    self.event("STOP acknowledgement is unconfirmed. The command was not retried; check the devices.", error=str(stop_error))
            state = "stopped" if cancelled else "fault"
            elapsed = self.clock() - self.started
            with self.lock:
                self.update(state=state, action="Further commands were cancelled. Physical stop requires confirmation.",
                            error=str(exc), stopAcknowledged=acknowledged, physicalStopConfirmed=False,
                            recoveryRequired=armed, elapsedSeconds=elapsed,
                            archiveState="incomplete" if self.record and self.record.log else "unavailable")
                self.event(str(exc), interrupted=True, faultDevice=self.status.get("faultDevice"),
                           summary=self._summary(state, elapsed))
        finally:
            if self.power is not None:
                try:
                    self.power.close()
                except RuntimeError as exc:
                    # The on-disk terminal event is already sealed. Expose this
                    # cleanup warning without appending to a finalized log.
                    self.update(powerWarning=str(exc))
                self.power = None
            self.update(sleepProtected=False)
            self._release()
