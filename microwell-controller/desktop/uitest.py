"""Offline native-window checks. The launcher supplies a disposable profile."""
from copy import deepcopy
import json
from pathlib import Path
import tkinter as tk
from tkinter import ttk

from desktop import model, tools


def _check(condition, message):
    if not condition:
        raise AssertionError(message)


def _widgets(parent):
    for child in parent.winfo_children():
        if child.winfo_ismapped():
            yield child
            yield from _widgets(child)


def _button(app, zh, en):
    caption = app.T(zh, en)
    for control in _widgets(app.root):
        if isinstance(control, ttk.Button) and control.cget("text") == caption:
            return control
    raise AssertionError(f"Missing button {caption!r} in {app.lang}")


def _example(lang):
    # Synthetic geometry for the diagram. Use no USB identifiers or COM ports.
    p = model.default_project(lang)
    p["experiment"]["id"] = "MW-DEMO"
    p["hardware"]["tubing"] = dict(innerDiameterMm=0.8, commonCm=5, commonDiameterMm=0.5,
                                   portsCm={"1": 15, "2": 10}, portsDiameterMm={"1": 0.3})
    return p


def _formats(out, passed):
    legacy = model.default_project("en")
    del legacy["experiment"]
    current = _example("zh")
    for version, project in enumerate((legacy, current), 1):
        path = out / f"workflow-v{version}.json"
        path.write_text(model.serialize(project), encoding="utf-8")
        text = path.read_text(encoding="utf-8")
        _check(json.loads(text)["version"] == version, f"Unexpected workflow version {version}")
        _check(model.parse(text) == project, f"Lost fields in v{version} workflow")
        passed.append(f"workflow-v{version}-roundtrip")

    tubing = current["hardware"]["tubing"]
    _check(round(model.tubing_volumes(tubing, 2, 1)["total"], 2) == 70.69, "Mixed ID volume")
    amounts = tools.budget(model.plan(current))
    _check((amounts[2], amounts[3], amounts[7], amounts[8]) == (120, 120, 100, 100), "Port totals")
    trace = tools.line_history(current["steps"], 2)
    _check((trace[1], trace[8], trace["COM"]) == ((2, 1), (7, 2), (7, 2)), "Line history")
    step = current["steps"][0]
    reading = dict(step, key=tools.route_key(current, step), stepId=step["id"])
    _check(tools.matches(current, step, reading), "Matching route")
    tubing["portsDiameterMm"]["1"] = 0.5
    _check(not tools.matches(current, step, reading), "Stale route after diameter change")
    passed.extend(["mixed-id-volume", "port-totals", "line-history", "calibration-invalidation"])


def _edit(app, update):
    before = deepcopy(app.project)
    app.page.focus(0)
    update()
    _button(app, "複製", "Duplicate").invoke()
    update()
    duplicated = deepcopy(app.project)
    steps = duplicated["steps"]
    _check(len(steps) == len(before["steps"]) + 1 and steps[0]["id"] != steps[1]["id"], "Duplicate ID")
    _check(len(app.page.tree.get_children()) == len(steps), "Edit missing from timeline table")
    _button(app, "下移", "Move down").invoke()
    update()
    _check(app.project["steps"][2] == steps[1], "Move down")
    for action, expected in ((app.undo, duplicated), (app.undo, before), (app.redo, duplicated), (app.undo, before)):
        action()
        update()
        _check(app.project == expected, "Undo/redo failed to restore the expected draft")


def _simulation(app, update, capture):
    _check(not app.busy(), "App is busy before offline test")
    app.simulate(deepcopy(app.project))
    update()
    status = app.live()
    _check(app.busy() and app.sim and status.get("mode") == "simulation" and status["state"] == "running",
           "Simulation did not start")
    _button(app, "步驟後暫停", "Pause after step")
    # Advance the simulator's clock only. No real-time waits or drivers.
    app.sim.tick(100)
    app.refresh()
    update()
    capture("run-zh")
    app.pause()
    paused = app.sim.tick(status["totalSeconds"])
    _check(paused["paused"] and paused["lastCompletedStepId"] == app.project["steps"][0]["id"],
           "Pause missed the step boundary")
    app.pause()
    _check(not app.sim.snapshot()["paused"], "Simulation did not resume")
    _check(app.live().get("mode") == "simulation", "Refusing to stop a non-simulation session")
    app.stop()
    update()
    _check(not app.busy(), "Simulation stop did not unlock the UI")
    _check(any(r["id"] == status["runId"] and r["status"] == "stopped" and r["mode"] == "simulation"
               for r in app.data.get("history", [])), "Stopped simulation missing from history")


_PAGES = {
    "home": ("編輯流程", "Edit protocol"),
    "protocol": ("流程範本", "Templates"),
    "tubing": ("路徑", "Route"),
    "tools": ("置換校正", "Displacement"),
    "run": ("開始模擬", "Simulate"),
    "history": ("全部摘要 CSV", "All summaries CSV"),
    "setup": ("更新串列埠", "Refresh ports"),
    "acceptance": ("儲存紀錄", "Save record"),
}

_TABS = {
    "tubing": ("tube_view", [
        ("all", "全部管路", "All lines"), ("profiles", "配置比較", "Compare profiles"),
        ("prime", "分段抽液排氣", "Segmented priming"), ("route", "路徑", "Route")]),
    "tools": ("tool_tab", [
        ("flow", "流量校正", "Flow rate"), ("stock", "試劑與廢液", "Inventory"),
        ("liquid", "管路液體", "Line history"), ("dead", "置換校正", "Displacement")]),
}


def run(app, output_dir: Path) -> list[str]:
    passed = []
    output_dir.mkdir(parents=True, exist_ok=True)
    _formats(output_dir, passed)
    capture = getattr(app, "capture", None) or (lambda name: None)
    update = app.root.update
    for lang in ("zh", "en"):
        app.set_lang(lang)
        app.commit(_example(lang))
        update()
        _check(app.lang == lang, "Language switch")
        for page, title in _PAGES.items():
            app.go(page)
            update()
            _button(app, *title)
            passed.append(f"{page}-{lang}")
            if page in ("protocol", "tubing", "run", "setup", "home"):
                app.layout_metrics[f"{page}-{lang}"] = [app.canvas.winfo_width(), app.inner.winfo_width()]
            if page in _TABS:
                field, tabs = _TABS[page]
                for key, zh, en in tabs:
                    _button(app, zh, en).invoke()
                    update()
                    _check(getattr(app, field) == key, f"Wrong tab after clicking {key}")
                    passed.append(f"{page}-{key}-{lang}")
            if page == "tubing":
                _check(any(c.itemcget(item, "text") == "70.69 µL" for c in _widgets(app.root)
                           if isinstance(c, tk.Canvas) for item in c.find_all() if c.type(item) == "text"),
                       "Mixed ID volume missing from route diagram")
            if page == "protocol" or lang == "zh" and page in ("home", "tubing", "setup"):
                capture(f"{page}-{lang}")
            if lang == "zh" and page == "protocol":
                _edit(app, update)
                passed.extend(["duplicate", "move", "undo-redo"])
            if lang == "zh" and page == "run":
                _simulation(app, update, capture)
                passed.extend(["simulation-pause-resume", "simulation-stop-history"])
    return passed
