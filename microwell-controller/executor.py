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
WARNING = "低於 60 µL/min 時採反覆啟停取得平均流量，瞬時流量不連續且可能不穩定。"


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
        raise ValueError(f"{name}須為有限數字。")
    if value < minimum or (maximum is not None and value > maximum):
        raise ValueError(f"{name}超出允許範圍。")
    if whole and int(value) != value:
        raise ValueError(f"{name}須為整數；實機體積暫存器以 µL 為單位，不自動四捨五入。")
    return int(value) if whole else float(value)


def register_rate(value, name):
    rate = number(value, name, 60, 120)
    if rate not in (60, 120):
        raise ValueError(f"{name}在此版實機模式只開放 60 或 120 µL/min。")
    return rate


def validate_project(project, acknowledgements):
    """Server-side validation; never accepts client-supplied hardware commands."""
    if not isinstance(acknowledgements, dict) or any(acknowledgements.get(k) is not True for k in ("routing", "primed", "pulsed")):
        raise ValueError("請核對孔位／出口、歸零灌管，以及脈衝流量與置換量三項條件。")
    if not isinstance(project, dict) or project.get("format") != "microwell-workflow" or type(project.get("version")) is not int or project["version"] != 1:
        raise ValueError("不支援的流程格式。")
    config = project.get("hardware")
    if not isinstance(config, dict) or config.get("capacityUl") != 250:
        raise ValueError("只支援此 250 µL 設備設定。")
    capacity = number(config.get("usableCapacityUl"), "可用容量", 0.000001, 250)
    for device in ("pump", "valve"):
        entry = config.get(device)
        if not isinstance(entry, dict) or not isinstance(entry.get("port"), str) or not entry["port"].strip():
            raise ValueError("請指定兩台設備的串口。")
        # Transport constructor validates address, baud and port without opening it.
        RTUClient(entry["port"], entry.get("address"), entry.get("baudrate", 9600))
    pump, valve = config["pump"], config["valve"]
    if pump["port"].strip().casefold() == valve["port"].strip().casefold():
        if pump["address"] == valve["address"] or pump.get("baudrate", 9600) != valve.get("baudrate", 9600):
            raise ValueError("共線泵與閥必須使用不同地址及相同鮑率。")
    entries = project.get("ports")
    if not isinstance(entries, list) or len(entries) != 8:
        raise ValueError("必須保留八個孔位。")
    ports, names = {}, set()
    for entry in entries:
        if not isinstance(entry, dict):
            raise ValueError("孔位資料格式錯誤。")
        pid = number(entry.get("id"), "孔號", 1, 8, whole=True)
        if pid in ports or entry.get("role") not in {"reagent", "wash", "chip", "waste", "unused"}:
            raise ValueError("孔號重複或用途錯誤。")
        name = entry.get("name")
        if not isinstance(name, str) or len(name) > 64:
            raise ValueError("孔位名稱超出範圍。")
        if entry["role"] != "unused":
            import unicodedata
            key = unicodedata.normalize("NFKC", name.strip()).casefold()
            if not key or key in names:
                raise ValueError("使用中的孔位必須命名且不可重名。")
            names.add(key)
        ports[pid] = entry
    steps = project.get("steps")
    if not isinstance(steps, list) or not 1 <= len(steps) <= 500:
        raise ValueError("流程須有 1–500 個片段。")
    ids, expanded = set(), 0

    def ref(step, key, role):
        pid = number(step.get(key), key, 1, 8, whole=True)
        if ports[pid]["role"] != role:
            raise ValueError(f"孔 {pid} 的用途與片段不符。")

    def volume(value, label, allow_zero=False):
        return number(value, label, 0 if allow_zero else 1, capacity, whole=True)

    for step in steps:
        if not isinstance(step, dict) or not isinstance(step.get("id"), str) or not step["id"] or step["id"] in ids:
            raise ValueError("片段識別碼格式錯誤或重複。")
        ids.add(step["id"])
        if step.get("type") == "infuse":
            ref(step, "sourcePort", "reagent"); ref(step, "chipPort", "chip")
            dose = volume(step.get("volumeUl"), "正式量")
            transition = volume(step.get("transitionUl"), "置換量", True)
            if dose + transition > capacity:
                raise ValueError("正式量加置換量超過可用容量，不會拆段補液。")
            flow = number(step.get("flowUlMin"), "平均注入流率", 1, 120)
            if flow >= 60:
                register_rate(flow, "連續注入流率")
            number(step.get("pulseVolumeUl", 1), "脈衝量", 1, 250, whole=True)
            register_rate(step.get("aspirateFlowUlMin"), "備液流率")
            conditioning = volume(step.get("conditioningUl", 0), "調理量", True)
            cycles = number(step.get("conditioningCycles", 0), "調理次數", 0, 100, whole=True)
            if bool(conditioning) != bool(cycles):
                raise ValueError("調理量與次數須同時為零，或同時大於零。")
            if cycles:
                ref(step, "wastePort", "waste")
            expanded += 4 + cycles * 4
        elif step.get("type") == "wash":
            ref(step, "washPort", "wash"); ref(step, "wastePort", "waste")
            volume(step.get("volumeUl"), "清洗量")
            cycles = number(step.get("cycles"), "清洗次數", 1, 100, whole=True)
            register_rate(step.get("flowUlMin"), "清洗排液流率")
            register_rate(step.get("aspirateFlowUlMin"), "清洗吸液流率")
            expanded += cycles * 4
        elif step.get("type") == "wait":
            number(step.get("durationSec"), "等待秒數", 0, 604800)
            expanded += 1
        else:
            raise ValueError("未知片段類型。")
    if expanded > 10000:
        raise ValueError("展開後動作過多。")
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
                raise ExecutionError(device + " 的地址、類型或錯誤回讀不符合條件，未啟動。")

    def state(self, device):
        with self.client(device) as bus:
            current, target = bus.read_registers(0x0003 if device == "pump" else 0x0001, 2)
            error = bus.read_registers(0x001F, 1)[0]
        if error:
            raise ExecutionError(f"{device} 錯誤暫存器：0x{error:04X}。")
        return current, target

    def select(self, port, check_cancel=None):
        port = number(port, "閥孔號", 1, 8, whole=True)
        with self.client("valve") as bus:
            if check_cancel is not None:
                check_cancel()
            bus.write_register(0x0002, port)

    def move(self, target, rate, check_cancel=None):
        target = number(target, "幫浦目標位置", 0, 250, whole=True)
        register_rate(rate, "硬體瞬時流率")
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
                raise ExecutionError("已有實機流程執行中。")
            self.cancel.clear()
            self.started = self.clock()
            self.status = {"state": "preflight", "runId": str(uuid.uuid4()), "stepId": None,
                           "action": "核對設備與初始位置", "phase": "preflight", "elapsedSeconds": 0,
                           "valvePort": None, "pumpPositionUl": None, "formalVolumeUl": 0,
                           "displacedVolumeUl": 0, "pulseIndex": 0, "warning": WARNING,
                           "error": None, "stopAcknowledged": None, "physicalStopConfirmed": False,
                           "projectSnapshot": candidate, "events": [], "mode": "hardware-position-derived"}
            self.thread = threading.Thread(target=self._execute, args=(candidate,), daemon=True)
            try:
                self.thread.start()
            except Exception as exc:
                self.thread = None
                self.status.update(state="fault", action="無法啟動執行緒；未送設備命令。", error=str(exc))
                raise ExecutionError("無法啟動實機流程執行緒。") from exc
            return deepcopy(self.status)

    def stop(self):
        with self.lock:
            if self.status["state"] in ACTIVE:
                self.cancel.set()
                self.status["state"] = "stopping"
                self.status["action"] = "已要求中止；等待停止指令結果"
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
            raise Cancelled("使用者中止；未完成片段不會自動續跑。")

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
            return f"孔 {pid}｜{names[pid]}"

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
                    raise ExecutionError(device + " 未在期限內回讀到目標位置；停止後續動作。")
                self.wait(0.06)

        def select(pid):
            self.check_cancel()
            # Pump may not be moved during a valve transition.
            stable("pump", position, 3)
            self.update(action="選通 " + label(pid), phase="select")
            current, target = driver.state("valve")
            self.check_cancel()
            if current != pid or target != pid:
                driver.select(pid, check_cancel=self.check_cancel)
            stable("valve", pid, 8)
            self.event("閥位回讀到位：" + label(pid), portId=pid)

        def move(target, rate, progress=None):
            nonlocal position, motion_attempted
            self.check_cancel()
            current, pending = driver.state("pump")
            self.check_cancel()
            if current != position or pending != position:
                raise ExecutionError("幫浦位置與流程預期不符，不啟動下一次移動。")
            motion_attempted = True  # A failed write may nevertheless have reached the device.
            driver.move(target, rate, check_cancel=self.check_cancel)
            stable("pump", target, abs(target - position) / rate * 60 + 8, progress)
            position = target

        def rinse(source, waste, volume, intake, output, cycles, phase):
            for cycle in range(cycles):
                select(source)
                self.update(action="吸入 " + label(source), phase=phase)
                move(volume, intake)
                select(waste)
                self.update(action="排至 " + label(waste), phase=phase)
                move(0, output)
                self.event(f"{phase} 第 {cycle + 1} 次完成", volumeUl=volume, portId=waste)

        try:
            self.check_cancel()
            driver = self.driver_factory(project["hardware"])
            self.check_cancel()
            driver.identify()
            self.check_cancel()
            # No automatic Home; the operator prepares and verifies the empty position.
            if driver.state("pump") != (0, 0):
                raise ExecutionError("開始前泵的目前與目標位置皆須為 0 µL；請先完成液路準備與歸零。")
            stable("pump", 0, 3)
            vc, vt = driver.state("valve")
            if vc != vt or not 1 <= vc <= 8:
                raise ExecutionError("閥的初始選通位置尚未確認。")
            stable("valve", vc, 3)
            with self.lock:
                self.check_cancel()
                self.status["state"] = "running"
            self.event("實機流程開始；所有劑量顯示為位置推算量，非流量感測結果。")
            for step in project["steps"]:
                self.check_cancel()
                self.update(stepId=step["id"], pulseIndex=0)
                if step["type"] == "wait":
                    self.update(action=step.get("label", "等待"), phase="wait")
                    self.wait(step["durationSec"])
                elif step["type"] == "wash":
                    rinse(step["washPort"], step["wastePort"], int(step["volumeUl"]), step["aspirateFlowUlMin"], step["flowUlMin"], int(step["cycles"]), "wash")
                else:
                    if step.get("conditioningCycles", 0):
                        rinse(step["sourcePort"], step["wastePort"], int(step["conditioningUl"]), step["aspirateFlowUlMin"], step["aspirateFlowUlMin"], int(step["conditioningCycles"]), "conditioning")
                    total = int(step["volumeUl"] + step["transitionUl"])
                    select(step["sourcePort"])
                    self.update(action="備液：" + label(step["sourcePort"]), phase="preparation")
                    move(total, step["aspirateFlowUlMin"])
                    select(step["chipPort"])
                    flow, delivered, pulse_index = step["flowUlMin"], 0, 0

                    def progress(current):
                        out = max(0, min(total, total - current))
                        self.update(formalVolumeUl=dose_before + max(0, out - step["transitionUl"]),
                                    displacedVolumeUl=displaced_before + min(step["transitionUl"], out))

                    if flow < 60:
                        while delivered < total:
                            self.check_cancel()
                            amount = min(int(step.get("pulseVolumeUl", 1)), total - delivered)
                            cycle_start = self.clock()
                            pulse_index += 1
                            self.update(action=f"脈衝 {pulse_index}：排出 {amount} µL 至 {label(step['chipPort'])}", phase="pulse_on", pulseIndex=pulse_index)
                            move(total - delivered - amount, 60, progress)
                            delivered += amount
                            period = amount / flow * 60
                            remaining = period - (self.clock() - cycle_start)
                            if remaining < 0:
                                self.event("通訊／動作時間超過目標週期；不補發追趕脈衝，實際平均流率可能較低。", latenessSeconds=-remaining, pulseIndex=pulse_index)
                            self.update(action="脈衝間歇等待；不補液", phase="pulse_off")
                            self.wait(max(0, remaining))
                            self.event("脈衝週期結束", pulseIndex=pulse_index, commandedVolumeUl=amount, elapsedCycleSeconds=self.clock() - cycle_start)
                    else:
                        self.update(action="連續排液至 " + label(step["chipPort"]), phase="delivery")
                        move(0, flow, progress)
                    dose_before += step["volumeUl"]
                    displaced_before += step["transitionUl"]
                self.event("片段完成（依位置回讀）", stepId=step["id"])
            with self.lock:
                self.check_cancel()
                self.status.update(state="completed", action="流程已結束（依位置回讀），仍需核對實際出液。", phase="completed", elapsedSeconds=self.clock() - self.started)
            self.event("實機程序結束；未驗證實際流率準確度。")
        except Exception as exc:
            cancelled = isinstance(exc, Cancelled)
            acknowledged = None
            if motion_attempted:
                try:
                    result = driver.stop()
                    acknowledged = bool(result.get("command_acknowledged"))
                    self.event("已送一次 STOP 並收到回覆；機械停止仍未確認。" if acknowledged else
                               "STOP 回覆未確認；不重送，請查看設備。")
                except Exception as stop_error:
                    acknowledged = False
                    self.event("STOP 回覆未確認；不重送，請查看設備。", error=str(stop_error))
            self.update(state="stopped" if cancelled else "fault", action="已取消後續命令；設備停止狀態需確認。", error=str(exc), stopAcknowledged=acknowledged,
                        physicalStopConfirmed=False, elapsedSeconds=self.clock() - self.started)
            self.event(str(exc), interrupted=True)
