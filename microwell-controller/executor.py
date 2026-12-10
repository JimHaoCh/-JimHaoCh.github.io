"""Finite-volume RS485 execution with explicit intermittent low-flow dosing.

Position readback is not a flow measurement. There is no command replay, automatic
homing, refill inside a dose, or catch-up burst when communication runs late.
"""
from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timezone
import math
import threading
import time
import uuid

import hardware
from modbus import RTUClient

ACTIVE = {"preflight", "running", "stopping"}
WARNING = "Below 60 µL/min, delivery is pulsed and may be unstable. The set rate is a time average."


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


def validate_project(project, acknowledgements):
    """Server-side validation; never accepts client-supplied hardware commands."""
    if not isinstance(acknowledgements, dict) or any(acknowledgements.get(k) is not True for k in ("routing", "primed", "pulsed")):
        raise ValueError("Confirm all three conditions: port routing and outlets, zero position and line priming, and pulsed delivery with line displacement.")
    if not isinstance(project, dict) or project.get("format") != "microwell-workflow" or type(project.get("version")) is not int or project["version"] != 1:
        raise ValueError("This protocol format is not supported.")
    config = project.get("hardware")
    if not isinstance(config, dict) or config.get("capacityUl") != 250:
        raise ValueError("Only this 250 µL device configuration is supported.")
    capacity = number(config.get("usableCapacityUl"), "Usable capacity", 0.000001, 250)
    for device in ("pump", "valve"):
        entry = config.get(device)
        if not isinstance(entry, dict) or not isinstance(entry.get("port"), str) or not entry["port"].strip():
            raise ValueError("Specify a serial port for both devices.")
        # Transport constructor validates address, baud and port without opening it.
        RTUClient(entry["port"], entry.get("address"), entry.get("baudrate", 9600))
    pump, valve = config["pump"], config["valve"]
    if pump["port"].strip().casefold() == valve["port"].strip().casefold():
        if pump["address"] == valve["address"] or pump.get("baudrate", 9600) != valve.get("baudrate", 9600):
            raise ValueError("Pump and valve on a shared bus must use different addresses and the same baud rate.")
    entries = project.get("ports")
    if not isinstance(entries, list) or len(entries) != 8:
        raise ValueError("All eight physical ports are required.")
    ports, names = {}, set()
    for entry in entries:
        if not isinstance(entry, dict):
            raise ValueError("The port data format is invalid.")
        pid = number(entry.get("id"), "Port ID", 1, 8, whole=True)
        if pid in ports or entry.get("role") not in {"reagent", "wash", "chip", "waste", "unused"}:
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
    steps = project.get("steps")
    if not isinstance(steps, list) or not 1 <= len(steps) <= 500:
        raise ValueError("A protocol must contain 1–500 steps.")
    ids, expanded = set(), 0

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
        if step.get("type") == "infuse":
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
            expanded += 4 + cycles * 4
        elif step.get("type") == "wash":
            ref(step, "washPort", "wash"); ref(step, "wastePort", "waste")
            volume(step.get("volumeUl"), "Wash volume")
            cycles = number(step.get("cycles"), "Wash cycles", 1, 100, whole=True)
            register_rate(step.get("flowUlMin"), "Wash discharge rate")
            register_rate(step.get("aspirateFlowUlMin"), "Wash aspiration rate")
            expanded += cycles * 4
        elif step.get("type") == "wait":
            number(step.get("durationSec"), "Wait duration in seconds", 0, 604800)
            expanded += 1
        else:
            raise ValueError("Unknown step type.")
    if expanded > 10000:
        raise ValueError("The expanded protocol contains too many actions.")
    return deepcopy(project)


class SerialDriver:
    def __init__(self, config):
        self.config = config

    def client(self, device):
        d = self.config[device]
        return RTUClient(d["port"], d["address"], d.get("baudrate", 9600))

    def identify(self):
        for device, expected in (("pump", 2), ("valve", 8)):
            with self.client(device) as bus:
                address, _, kind, _, error = bus.read_registers(0x001B, 5)
            match = kind >> 8 == expected if device == "pump" else kind == expected
            if address != self.config[device]["address"] or not match or error != 0:
                raise ExecutionError(device + " address, type, or error readback does not meet preflight requirements. No run was started.")

    def state(self, device):
        with self.client(device) as bus:
            current, target = bus.read_registers(0x0003 if device == "pump" else 0x0001, 2)
            error = bus.read_registers(0x001F, 1)[0]
        if error:
            raise ExecutionError(f"{device} error register: 0x{error:04X}.")
        return current, target

    def select(self, port, check_cancel=None):
        port = number(port, "Valve port ID", 1, 8, whole=True)
        with self.client("valve") as bus:
            if check_cancel is not None:
                check_cancel()
            bus.write_register(0x0002, port)

    def move(self, target, rate, check_cancel=None):
        target = number(target, "Pump target position", 0, 250, whole=True)
        register_rate(rate, "Instantaneous pump rate")
        check_cancel = check_cancel or (lambda: None)
        with self.client("pump") as bus:
            check_cancel()
            bus.write_register(0x0007, int(rate // 60))
            # A STOP request received while the speed transaction was in flight
            # must prevent the independent target-position write.
            check_cancel()
            bus.write_register(0x0004, target)

    def stop(self):
        d = self.config["pump"]
        return hardware.stop_pump(d["port"], d["address"], d.get("baudrate", 9600))


class Runner:
    def __init__(self, driver_factory=SerialDriver, clock=time.monotonic):
        self.driver_factory, self.clock = driver_factory, clock
        self.lock = threading.RLock()
        self.cancel = threading.Event()
        self.thread = None
        self.started = 0
        self.status = {"state": "idle", "events": [], "physicalStopConfirmed": False}

    def snapshot(self):
        with self.lock:
            result = deepcopy(self.status)
            if result["state"] in ACTIVE:
                result["elapsedSeconds"] = max(0, self.clock() - self.started)
            return result

    def update(self, **values):
        with self.lock:
            self.status.update(values)

    def event(self, message, **values):
        with self.lock:
            self.status["events"].append({"time": datetime.now(timezone.utc).isoformat(), "elapsedSeconds": self.clock() - self.started, "message": message, **values})
            if len(self.status["events"]) > 1000:
                self.status["events"].pop(0)
                self.status["eventsTruncated"] = True

    def start(self, project, acknowledgements):
        candidate = validate_project(project, acknowledgements)
        with self.lock:
            if self.status["state"] in ACTIVE or (self.thread is not None and self.thread.is_alive()):
                raise ExecutionError("A hardware run is already active.")
            self.cancel.clear()
            self.started = self.clock()
            self.status = {"state": "preflight", "runId": str(uuid.uuid4()), "stepId": None,
                           "action": "Checking devices and initial positions", "phase": "preflight", "elapsedSeconds": 0,
                           "valvePort": None, "pumpPositionUl": None, "formalVolumeUl": 0,
                           "displacedVolumeUl": 0, "pulseIndex": 0, "warning": WARNING,
                           "error": None, "stopAcknowledged": None, "physicalStopConfirmed": False,
                           "projectSnapshot": candidate, "events": [], "mode": "hardware-position-derived"}
            self.thread = threading.Thread(target=self._execute, args=(candidate,), daemon=True)
            try:
                self.thread.start()
            except Exception as exc:
                self.thread = None
                self.status.update(state="fault", action="Could not start the execution thread. No device commands were sent.", error=str(exc))
                raise ExecutionError("Could not start the hardware execution thread.") from exc
            return deepcopy(self.status)

    def stop(self):
        with self.lock:
            if self.status["state"] in ACTIVE:
                self.cancel.set()
                self.status["state"] = "stopping"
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

    def wait(self, seconds):
        if self.cancel.wait(max(0, seconds)):
            self.check_cancel()

    def _execute(self, project):
        driver = None
        motion_attempted = False
        position = 0
        dose_before, displaced_before = 0, 0
        names = {p["id"]: p["name"] for p in project["ports"]}

        def label(pid):
            return f"P{pid} · {names[pid]}"

        def stable(device, target, timeout, progress=None):
            deadline, count = self.clock() + timeout, 0
            while True:
                self.check_cancel()
                current, commanded = driver.state(device)
                self.check_cancel()
                if device == "pump":
                    self.update(pumpPositionUl=current)
                else:
                    self.update(valvePort=current if 1 <= current <= 8 else None)
                if progress:
                    progress(current)
                if current == target and commanded == target:
                    count += 1
                    if count >= 2:
                        return
                else:
                    count = 0
                if self.clock() >= deadline:
                    raise ExecutionError(device + " did not report the target position before the timeout. Further actions were cancelled.")
                self.wait(0.06)

        def select(pid):
            self.check_cancel()
            # Pump may not be moved during a valve transition.
            stable("pump", position, 3)
            self.update(action="Select " + label(pid), phase="select")
            current, target = driver.state("valve")
            self.check_cancel()
            if current != pid or target != pid:
                driver.select(pid, check_cancel=self.check_cancel)
            stable("valve", pid, 8)
            self.event("Valve position readback matched: " + label(pid), portId=pid)

        def move(target, rate, progress=None):
            nonlocal position, motion_attempted
            self.check_cancel()
            current, pending = driver.state("pump")
            self.check_cancel()
            if current != position or pending != position:
                raise ExecutionError("Pump position does not match the expected position. The next move was not started.")
            motion_attempted = True  # A failed write may nevertheless have reached the device.
            driver.move(target, rate, check_cancel=self.check_cancel)
            stable("pump", target, abs(target - position) / rate * 60 + 8, progress)
            position = target

        def rinse(source, waste, volume, intake, output, cycles, phase):
            for cycle in range(cycles):
                select(source)
                self.update(action="Aspirate from " + label(source), phase=phase)
                move(volume, intake)
                select(waste)
                self.update(action="Dispense to " + label(waste), phase=phase)
                move(0, output)
                self.event(f"{phase} cycle {cycle + 1} completed", volumeUl=volume, portId=waste)

        try:
            self.check_cancel()
            driver = self.driver_factory(project["hardware"])
            self.check_cancel()
            driver.identify()
            self.check_cancel()
            # No automatic Home; the operator prepares and verifies the empty position.
            if driver.state("pump") != (0, 0):
                raise ExecutionError("Both current and target pump positions must be 0 µL before starting. Complete fluid-path preparation and zeroing first.")
            stable("pump", 0, 3)
            vc, vt = driver.state("valve")
            if vc != vt or not 1 <= vc <= 8:
                raise ExecutionError("The initial valve position has not been confirmed.")
            stable("valve", vc, 3)
            with self.lock:
                self.check_cancel()
                self.status["state"] = "running"
            self.event("Hardware run started. Displayed volumes are position-derived estimates, not flow sensor measurements.")
            for step in project["steps"]:
                self.check_cancel()
                self.update(stepId=step["id"], pulseIndex=0, deliveryStage=None)
                if step["type"] == "wait":
                    self.update(action=step.get("label", "Wait"), phase="wait")
                    self.wait(step["durationSec"])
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
                            self.wait(max(0, remaining))
                            self.event("Pulse cycle completed", pulseIndex=pulse_index, commandedVolumeUl=amount, elapsedCycleSeconds=self.clock() - cycle_start)
                    else:
                        self.update(action="Continuous delivery to " + label(step["chipPort"]), phase="delivery")
                        move(0, flow, progress)
                    dose_before += step["volumeUl"]
                    displaced_before += step["transitionUl"]
                self.event("Step completed (position readback)", stepId=step["id"])
            with self.lock:
                self.check_cancel()
                self.status.update(state="completed", action="Protocol completed (position readback). Actual delivery still requires verification.", phase="completed", elapsedSeconds=self.clock() - self.started)
            self.event("Hardware run completed. Actual flow-rate accuracy has not been verified.")
        except Exception as exc:
            cancelled = isinstance(exc, Cancelled)
            acknowledged = None
            if motion_attempted:
                try:
                    result = driver.stop()
                    acknowledged = bool(result.get("command_acknowledged"))
                    self.event("One STOP command was acknowledged. Physical stop remains unconfirmed." if acknowledged else
                               "STOP acknowledgement is unconfirmed. The command was not retried; check the devices.")
                except Exception as stop_error:
                    acknowledged = False
                    self.event("STOP acknowledgement is unconfirmed. The command was not retried; check the devices.", error=str(stop_error))
            self.update(state="stopped" if cancelled else "fault", action="Further commands were cancelled. Physical stop requires confirmation.", error=str(exc), stopAcknowledged=acknowledged,
                        physicalStopConfirmed=False, elapsedSeconds=self.clock() - self.started)
            self.event(str(exc), interrupted=True)
