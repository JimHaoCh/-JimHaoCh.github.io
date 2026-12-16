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


def _canvas(app, tag):
    for w in _widgets(app.root):
        if isinstance(w, tk.Canvas) and w.find_withtag(tag):
            return w
    raise AssertionError(f"Missing diagram: {tag}")


def _timeline(app, update, passed):
    t = app.page
    c = t.canvas
    _check(len(c.find_withtag("timeline-ruler")) == 5, "Timeline scale")
    start, end = (round(sum(t.spans[i])/2) for i in (0, 2))
    y = t.track_y+12
    c.event_generate("<Motion>", x=end, y=y)
    _check(c.itemcget("timeline-preview", "text").startswith("03"), "Incorrect timeline hover")
    before = deepcopy(app.project)
    c.event_generate("<ButtonPress-1>", x=start, y=y)
    c.event_generate("<B1-Motion>", x=end, y=y)
    _check(c.find_withtag("timeline-drop"), "Missing drop marker")
    c.event_generate("<ButtonRelease-1>", x=end, y=y)
    update()
    _check(app.project["steps"][-1] == before["steps"][0], "Timeline drag")
    app.undo()
    update()
    _check(app.project == before, "Timeline undo")
    passed.extend(["time-ruler", "hover-preview", "drop-marker", "timeline-move-undo"])


def _lines(app, update, passed):
    c = _canvas(app, "tube-A")
    original = deepcopy(app.project)
    for key, expected in zip("ABC", ("10", "5", "15")):
        item = c.find_withtag("tube-"+key)[0]
        a,b,d,e = c.coords(item)
        for event in ("<Motion>", "<Button-1>", "<ButtonRelease-1>"):
            c.event_generate(event, x=round((a+d)/2), y=round((b+e)/2))
        _check(c.itemcget("tube-hit-"+key, "fill") != c.cget("bg"), "Line hover "+key)
        box = app.root.focus_lastfor()
        _check(isinstance(box, ttk.Entry) and box.get() == expected, "Line focus "+key)
    c.event_generate("<Leave>")
    update()
    _check(original == app.project, "Preview must not apply changes")
    passed.extend(["tube-hover", "tube-focus-abc", "tube-draft-preserved"])


def _animated(app, update, capture, passed):
    """Drive the real widget using the existing simulation clock. No serial code."""
    demo = deepcopy(app.project)
    demo["steps"] = demo["steps"][:2]
    demo["steps"][0]["flowUlMin"] = 120
    original = deepcopy(app.project)
    speed = app.sim_speed
    app.sim_speed = 30
    app.simulate(demo)
    # Replace wall-clock advancement with deterministic samples for screenshots.
    app.sim_speed = 0
    update()
    diagram = app.page
    c = diagram.c
    _check(diagram.direction == 1 and len(c.find_withtag("flow-motion")) == 6, "Draw animation")
    diagram.place(.20)
    old = c.coords("flow-motion")
    diagram.place(.28)
    _check(c.coords("flow-motion")[0] > old[0], "Wrong animation direction")
    diagram.toggle.invoke()
    _check(diagram.timer is None and c.itemcget("flow-motion","state") == "hidden" and
           c.find_withtag("flow-arrow"), "Reduced motion lost direction")
    diagram.toggle.invoke()
    _check(diagram.timer is not None, "Animation did not resume")
    x,y = map(round, diagram.centers[7])
    c.event_generate("<Button-1>", x=x, y=y)
    c.event_generate("<Leave>")
    _check(diagram.pinned == 7 and "P7" in diagram.detail.cget("text") and
           app.live()["valvePort"] == 2, "Port inspection must not change simulated valve")
    c.event_generate("<Button-1>", x=x, y=y)
    c.event_generate("<Leave>")
    passed.extend(["draw-chevron", "motion-toggle", "pin-read-only"])
    recording = getattr(app, "record_demo", False)
    samples = range(0, 221, 3) if recording else (0,30,60,90,120,150,171,219)
    last = 0
    for second in samples:
        app.sim.tick(second-last)
        last = second
        app.callback()
        update()
        if second in (30,90,150,219):
            role = {30:"reagent", 90:"chip", 150:"wash", 219:"waste"}[second]
            _check(c.find_withtag("flow-"+role), "Wrong symbol for " + role)
            _check(diagram.direction == (1 if role in ("reagent","wash") else -1), "Wrong port direction")
            passed.append("endpoint-"+role)
        if second == 90:
            diagram.place(.20)
            old = c.coords("flow-motion")
            diagram.place(.28)
            _check(c.coords("flow-motion")[0] < old[0], "Discharge arrow failed")
            passed.append("dispense-chevron")
        if recording:
            diagram.place((second/30/1.45) % 1)
            capture(f"playback-{second//3:03d}")
        if second == 30:
            capture("draw-zh")
        elif second == 90:
            capture("delivery-zh")
    app.stop()
    update()
    _check(diagram.timer is None and not c.find_withtag("flow-motion"), "Animation survived stop")
    _check(app.project == original, "Diagram edited the draft")
    app.sim_speed = speed
    app.refresh()
    update()
    _check(not c.winfo_exists(), "Old canvas leaked")
    passed.extend(["motion-stop-cleanup", "preview-draft-isolation"])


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


def _selected_route(app, update, passed):
    app.page.focus(1)
    update()
    app.go("tubing")
    update()
    _check(app.tube_view == "route" and app.tube_route == (7, 8), "Wash route did not follow selection")
    app.go("protocol")
    update()
    app.page.focus(0)
    update()
    _check(app.selected_step_id == app.project["steps"][0]["id"], "Could not restore first step")
    passed.append("tube-follows-selected-step")


def _review_shortage(app, passed):
    """Open only the modal, never start a runner or click a device action."""
    from desktop import monitor
    p = deepcopy(app.project)
    for space, blocked in ((10, True), (100, False)):
        p["inventory"] = {"8": dict(name=p["ports"][7]["name"], role="waste", availableUl=space, reserveUl=None)}
        inspected = {}

        def inspect(retries=300):
            modal = next(w for w in app.root.winfo_children() if isinstance(w, tk.Toplevel))
            widgets = list(_widgets(modal))
            buttons = [w for w in widgets if isinstance(w, ttk.Checkbutton)]
            start = next((w for w in widgets if isinstance(w, ttk.Button) and w.cget("text") == "啟動實機"), None)
            ready = (modal.grab_current() == modal and modal.winfo_viewable()
                     and len(buttons) == 3 and start is not None)
            if not ready and retries:
                modal.after(20, inspect, retries-1)
                return
            try:
                inspected.update(ready=bool(ready), flags=len(buttons))
                if ready:
                    inspected["initially_disabled"] = bool(start.instate(("disabled",)))
                    for widget in buttons:
                        widget.invoke()
                    inspected["checked"] = sum(bool(w.instate(("selected",))) for w in buttons)
                    inspected["disabled"] = bool(start.instate(("disabled",)))
            finally:
                modal.destroy()

        app.root.after(20, inspect)
        result = monitor.review(app, p, model.plan(p))
        expected = dict(ready=True, flags=3, initially_disabled=True, checked=3, disabled=blocked)
        _check(inspected == expected and result is None, f"Review with {space} µL free: {inspected!r}")
    passed.extend(["insufficient-waste-blocks-start", "sufficient-waste-allows-review"])


def _prime_and_pulses(app, update, capture, passed):
    from desktop.tubing import _prime_job

    draft = deepcopy(app.project)
    app.simulate(_prime_job(draft, 2, 40, 20, 60))
    _check(app.sim.tick(200)["state"] == "completed", "Priming simulation incomplete")
    app._finish_sim()
    app.callback()
    update()
    captions = {w.cget("text") for w in _widgets(app.root) if isinstance(w, ttk.Button)}
    _check(not captions.intersection(("實機核對", "開始模擬")), "Main workflow buttons on priming result")
    back = _button(app, "返回排氣設定", "Back to priming")
    capture("prime-complete-zh")
    back.invoke()
    update()
    _check(app.active == "tubing" and app.tube_view == "prime", "Wrong priming destination")
    _check(app.project == draft, "Returning from priming changed the workflow")
    passed.extend(["prime-complete-isolated", "prime-return-settings"])

    previous_speed = app.sim_speed
    try:
        app.sim_speed = 30
        app.simulate(draft)
        # Check both sides of a pulse without admitting a wall-clock poll between samples.
        for delta, phase in ((60.25, "pulse_on"), (1.5, "pulse_off")):
            snapshot = app.sim.tick(delta)
            _check(snapshot["phase"] == phase, "Wrong sampled phase")
            app.callback()
            app.root.update_idletasks()
            diagram = app.page
            _check("脈衝摘要" in diagram.head.cget("text") and
                   str(snapshot["pulseCount"]) in diagram.head.cget("text"), "Pulse summary is missing")
            _check(not diagram.direction and diagram.timer is None and
                   not diagram.c.find_withtag("flow-motion") and not diagram.c.find_withtag("flow-arrow"),
                   "High-speed summary incorrectly indicates continuous flow")
        capture("pulse-zh")
        _check(app.sim and app.live()["mode"] == "simulation", "Refusing to send hardware STOP")
        app.stop()
        update()
        _check(not app.busy() and app.project == draft, "Pulse simulation did not exit cleanly")
        passed.extend(["pulse-summary-30x", "pulse-summary-no-arrows"])
    finally:
        app.sim_speed = previous_speed


def _diagnostic(app, update, capture, passed):
    """Exercise the installed diagnostic and JSON export on a synthetic COM5."""
    from tempfile import TemporaryDirectory
    from time import monotonic, sleep
    from tkinter import filedialog
    import modbus

    queries = [modbus.read_request(128, start, n) for start, n in ((0x001B, 5), (0x001D, 1), (1, 2))]
    replies = ((128, 4, 1, 256, 0), (1,), (0, 0))
    traffic = []

    class OfflinePort:
        def __init__(self, **opts):
            _check((opts["port"], opts["baudrate"]) == ("COM5", 9600), "Unexpected diagnostic port")
            self.buffer = bytearray()

        def reset_input_buffer(self):
            _check(not self.buffer, "Unread diagnostic data")

        def write(self, request):
            i = len(traffic)
            traffic.append(request)
            _check(i < len(queries) and request == queries[i], "Unexpected diagnostic request")
            data = b"".join(v.to_bytes(2, "big") for v in replies[i])
            self.buffer.extend(modbus.frame(bytes((128, 3, len(data))) + data))
            return len(request)

        def read(self, n):
            chunk = self.buffer[:n]
            del self.buffer[:n]
            return bytes(chunk)

        def close(self):
            pass

    def settle():
        deadline = monotonic() + 5
        while app.pending and monotonic() < deadline:
            update()
            sleep(.01)
        _check(not app.busy(), "Diagnostic UI did not become idle")
        update()

    project, wiring = app.project, app.wiring
    undo, redo = list(app.undo_stack), list(app.redo_stack)
    prior = app.last_sim, app._dismissed_run, app.return_prime
    draft = deepcopy(project)
    draft["hardware"]["pump"]["port"] = "COM4"
    draft["hardware"]["valve"]["port"] = "COM5"
    factory, dialog = modbus._serial_factory, filedialog.asksaveasfilename
    modbus._serial_factory = OfflinePort
    try:
        _check(app.commit(deepcopy(draft), wiring="isolated"), "Could not prepare diagnostic example")
        app.go("setup")
        update()
        caption = app.T("唯讀比對", "Compare reads")
        buttons = [w for w in _widgets(app.root) if isinstance(w, ttk.Button) and w.cget("text") == caption]
        _check(len(buttons) == 2 and not traffic, "Expected two idle diagnostic actions")
        buttons[1].invoke()
        settle()
        text = " ".join(str(w.cget("text")) for w in _widgets(app.root) if isinstance(w, tk.Label))
        for term in ("0x001D", app.T("復位位置", "Reset position"), app.T("單筆", "Single"), app.T("連續", "Block")):
            _check(term in text, "Missing diagnostic label " + term)
        capture("diagnosis-" + app.lang)
        with TemporaryDirectory(prefix="microwell-fake-") as folder:
            target = Path(folder) / "diagnostic.json"
            filedialog.asksaveasfilename = lambda **kw: str(target)
            _button(app, "匯出診斷", "Export diagnostic").invoke()
            settle()
            report = json.loads(target.read_bytes())
            _check(report["complete"] and report["block_type"] == report["single_type"] == 1
                   and report["type_matches_expected"] is False and report["position"] == [0, 0]
                   and report["hardware_execution_ready"] is False, "Incorrect exported diagnostic")
            _check([bytes.fromhex(f["tx_hex"]) for f in report["frames"]] == queries
                   and all(f["rx_hex"] for f in report["frames"]), "Missing serial trace")
        _check(traffic == queries and app.project == draft, "Unexpected I/O or setup edits")
        passed.append("diagnostic-read-export-" + app.lang)
    finally:
        filedialog.asksaveasfilename = dialog
        modbus._serial_factory = factory
        if not app.busy():
            _check(app.commit(project, wiring=wiring), "Could not restore setup")
            app.undo_stack, app.redo_stack = undo, redo
            app.last_sim, app._dismissed_run, app.return_prime = prior
            update()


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
                    if key == "prime" and lang=="zh":
                        for tag in ("prime-intake","prime-waste","prime-manual"):
                            _canvas(app, tag)
                        capture("prime-zh")
                        passed.append("prime-icons")
                    if key == "liquid" and lang=="zh":
                        _canvas(app, "line-symbol")
                        capture("lines-zh")
                        passed.append("line-symbols")
            if page == "tubing":
                if lang == "zh":
                    _lines(app, update, passed)
                _check(any(c.itemcget(item, "text") == "70.69 µL" for c in _widgets(app.root)
                           if isinstance(c, tk.Canvas) for item in c.find_all() if c.type(item) == "text"),
                       "Mixed ID volume missing from route diagram")
            if page == "protocol" or lang == "zh" and page in ("home", "tubing", "setup"):
                capture(f"{page}-{lang}")
            if page == "setup":
                _diagnostic(app, update, capture, passed)
            if lang == "zh" and page == "protocol":
                _timeline(app, update, passed)
                _edit(app, update)
                _selected_route(app, update, passed)
                passed.extend(["duplicate", "move", "undo-redo"])
            if lang == "zh" and page == "run":
                _animated(app, update, capture, passed)
                _simulation(app, update, capture)
                passed.extend(["simulation-pause-resume", "simulation-stop-history"])
                _prime_and_pulses(app, update, capture, passed)
                _review_shortage(app, passed)
    return passed
