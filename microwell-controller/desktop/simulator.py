"""Offline, deterministic workflow playback. Time advances only through tick()."""
from copy import deepcopy
from datetime import datetime, timezone
from uuid import uuid4

from desktop import VERSION
from desktop.model import delivery_at, plan
from executor import number


def _now():
    return datetime.now(timezone.utc).isoformat()


class Simulation:
    def __init__(self, project, lang="zh"):
        compiled = plan(project)
        self._actions = compiled["actions"]
        self._lang = lang
        self._index = 0
        self._sample_interval = 0
        self._source = None
        self._dose = self._displacement = 0
        self._status = dict(
            format="microwell-simulation-log", version=1, softwareVersion=VERSION,
            mode="simulation", state="running", runId=str(uuid4()), startedAt=_now(),
            projectSnapshot=compiled["projectSnapshot"], events=[], eventsTruncated=False,
            stepId=None, lastCompletedStepId=None, actionId=None, actionType=None, action="",
            elapsedSeconds=0, totalSeconds=compiled["totalSeconds"], actionElapsedSeconds=0,
            paused=False, pauseRequested=False, checkpoint=None, phase="preparation",
            motion=None, motionPort=None, valvePort=None, pumpPositionUl=0, lastDispense=None,
            formalVolumeUl=0, displacedVolumeUl=0, deliveryStage=None, pulseIndex=0,
            instantFlowUlMin=0, averageFlowUlMin=0, error=None, warning=None,
            physicalStopConfirmed=False, stopAcknowledged=None, recoveryRequired=False,
            sleepProtected=False, archiveState="unavailable")
        if "strokes" in compiled:
            self._status.update(primeDischargedUl=0, volumeBasis=compiled["volumeBasis"])
        self._event("started", self._t("模擬開始", "Simulation started"))
        self._advance(0)

    def _t(self, zh, en):
        return zh if self._lang == "zh" else en

    def snapshot(self):
        result = deepcopy(self._status)
        # Only expose the current display cadence while playing a pulse train.
        # Command fields, playback time, totals and the saved log remain unchanged.
        if result["phase"] in ("pulse_on", "pulse_off"):
            pulse = self._actions[self._index]["pulse"]
            result["pulseCount"] = pulse["count"]
            result["shortestPhaseSeconds"] = min(pulse[k] for k in
                ("onSeconds", "offSeconds", "lastOnSeconds", "lastOffSeconds"))
            result["sampleIntervalSeconds"] = self._sample_interval
        return result

    def _event(self, kind, message, action=None):
        s = self._status
        event = dict(time=_now(), elapsedSeconds=s["elapsedSeconds"], kind=kind,
                     stepId=s["stepId"], message=message)
        if action:
            event.update(actionId=action["id"], actionType=action["type"])
            for k in ("portId", "sourcePort", "volumeUl", "flowUlMin", "primeIndex", "primeCount"):
                if k in action:
                    event[k] = action[k]
            if action["type"] == "checkpoint":
                event["label"] = action["label"]
            if "primeIndex" in action:
                event["primeDischargedUl"] = s["primeDischargedUl"]
        if len(s["events"]) == 1000:
            del s["events"][0]
            s["eventsTruncated"] = True
        s["events"].append(event)

    def _enter(self, a):
        s = self._status
        kind, port = a["type"], a["portId"]
        title = a["label"]
        if kind == "select":
            s["valvePort"] = port
            title = self._t("切換至", "Select ") + f"P{port}"
        elif kind in ("aspirate", "dispense"):
            if kind == "aspirate":
                self._source = port
                title = self._t("吸入", "Draw")
            else:
                title = self._t("排出", "Deliver")
            title = f"{title} · P{port} · {a['volumeUl']:g} µL"
        elif kind == "checkpoint":
            s.update(checkpoint=dict(stepId=a["stepId"], label=title), paused=True)
        if "primeIndex" in a:
            s.update(primeIndex=a["primeIndex"], primeCount=a["primeCount"],
                     primeStrokeUl=a["primeStrokeUl"])
        s.update(action=title, actionId=a["id"], actionType=kind, stepId=a["stepId"],
                 actionElapsedSeconds=0, phase=a["phase"], pulseIndex=0, deliveryStage=None,
                 motion=None, motionPort=None, averageFlowUlMin=a.get("flowUlMin", 0),
                 instantFlowUlMin=0)
        self._event("checkpoint" if kind == "checkpoint" else "action_started", title, a)

    def _position(self, a):
        s = self._status
        point = delivery_at(a, s["actionElapsedSeconds"])
        if point["pistonUl"] is not None:
            s["pumpPositionUl"] = point["pistonUl"]
        s.update(formalVolumeUl=self._dose + point["formalDeliveredUl"],
                 displacedVolumeUl=self._displacement + point["transitionDeliveredUl"],
                 instantFlowUlMin=point["instantFlowUlMin"],
                 motion=a["type"] if point["on"] else None,
                 motionPort=a["portId"] if point["on"] else None)
        if a["phase"] == "delivery" and a["type"] == "dispense":
            s["deliveryStage"] = point["phase"]
        if point["cycleIndex"] is not None:
            s.update(phase="pulse_on" if point["on"] else "pulse_off",
                     pulseIndex=min(a["pulse"]["count"], point["cycleIndex"] + 1))
        return point["complete"]

    def _finish(self, a):
        s = self._status
        if a["type"] == "dispense":
            self._dose, self._displacement = s["formalVolumeUl"], s["displacedVolumeUl"]
            s["lastDispense"] = dict(stepId=a["stepId"], sourcePort=self._source,
                                     portId=a["portId"], phase=a["phase"])
            if "primeIndex" in a:
                # Only whole completed discharges count as priming strokes.
                s["primeDischargedUl"] += a["volumeUl"]
        confirmed = a["type"] == "checkpoint"
        self._event("checkpoint_confirmed" if confirmed else "action_completed",
                    self._t("已確認", "Confirmed") if confirmed else self._t("完成", "Done") + " · " + s["action"], a)
        self._index += 1
        done = self._index == len(self._actions)
        if done or self._actions[self._index]["stepId"] != a["stepId"]:
            s["lastCompletedStepId"] = a["stepId"]
            if done:
                s["elapsedSeconds"] = s["totalSeconds"]
                self._end("completed", self._t("模擬完成", "Simulation completed"))
            elif s["pauseRequested"]:
                s.update(paused=True, pauseRequested=False, phase="paused", averageFlowUlMin=0)
                self._event("paused", self._t("步驟完成，模擬暫停", "Paused after step"))

    def _advance(self, seconds):
        s = self._status
        while s["state"] == "running" and not s["paused"]:
            a = self._actions[self._index]
            if s["actionId"] != a["id"]:
                self._enter(a)
                if s["checkpoint"]:
                    return  # Discard overshoot. Confirmation starts a new time interval.
            duration = a["durationSec"]
            offset = s["actionElapsedSeconds"]
            delta = min(seconds, duration - offset)
            seconds -= delta
            s["elapsedSeconds"] += delta
            s["actionElapsedSeconds"] = duration if delta >= duration - offset else offset + delta
            if not self._position(a):
                return
            self._finish(a)

    def tick(self, delta_seconds):
        delta = number(delta_seconds, self._t("模擬時間間隔", "Simulation interval"))
        self._advance(delta)
        self._sample_interval = min(delta, self._status["actionElapsedSeconds"])
        return self.snapshot()

    def pause(self):
        s = self._status
        if s["state"] == "running" and not s["checkpoint"]:
            if s["paused"]:
                s["paused"] = False
                self._event("resumed", self._t("繼續模擬", "Simulation resumed"))
                self._advance(0)
            else:
                s["pauseRequested"] = not s["pauseRequested"]
        return self.snapshot()

    def confirm(self, run_id, step_id):
        s = self._status
        if (s["state"] != "running" or s["runId"] != run_id or
                not s["checkpoint"] or s["checkpoint"]["stepId"] != step_id):
            raise ValueError(self._t("此確認點已失效。", "This checkpoint is no longer pending."))
        s.update(paused=False, checkpoint=None)
        self._finish(self._actions[self._index])
        self._advance(0)
        return self.snapshot()

    def _end(self, state, message):
        self._status.update(state=state, phase=state, action=message, endedAt=_now(),
                            paused=False, pauseRequested=False, checkpoint=None,
                            motion=None, motionPort=None, averageFlowUlMin=0, instantFlowUlMin=0)
        self._event(state, message)

    def stop(self):
        if self._status["state"] == "running":
            self._end("stopped", self._t("模擬已停止", "Simulation stopped"))
        return self.snapshot()
