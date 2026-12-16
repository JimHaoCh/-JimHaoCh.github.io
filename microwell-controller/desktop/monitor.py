"""Native, read-only motion view and a disposable run confirmation dialog."""
from copy import deepcopy

from desktop import tools, tubing
from desktop.errors import message as error_message
from desktop.flowstate import pulse_summary
from desktop.flowview import FlowView

from desktop.widgets import (tk, ttk, card, row, button, label, combo, fmt, clock,
                             FONT, INK, BLUE, TEAL, LINE, WHITE, MUTED, PALE, AMBER, RED)


def _requirements(p, plan):
    totals = tools.budget(plan)
    for port in sorted(p["ports"], key=lambda v: v["id"]):
        i = port["id"]
        item = (p.get("inventory") or {}).get(str(i), {})
        balance = None
        if (item.get("name") == port["name"] and item.get("role") == port["role"]
                and item.get("availableUl") is not None):
            balance = item["availableUl"] - (item.get("reserveUl") or 0)
        yield port, totals.get(i, 0), balance


def _shortages(p, plan):
    return [f"P{port['id']}" for port, needed, usable in _requirements(p, plan)
            if needed and usable is not None and needed > usable]


def _checks(T, project, prime):
    if prime:
        inlets = tubing.chip_ports(project)
        note = (T(f"{inlets} 另行手動排氣。", f"Prime {inlets} manually.") if inlets else
                T("尚未設定晶片入口。", "No chip inlet configured."))
        return [
            ("primeRouting", T("已確認來源與 P8 廢液管路。", "I verified the source and waste route to P8.")),
            ("primeZero", T("已確認柱塞在零位，設備可開始。", "I verified the pump is at zero and ready.")),
            ("primeWaste", T("已確認廢液空間足夠。", "I checked waste space. ") + note),
        ]
    used = sorted({s["chipPort"] for s in project["steps"] if s["type"] == "infuse"})
    inlets = " / ".join(f"P{i}" for i in used)
    primed = (T(f"已確認幫浦歸零、管路預充及 {inlets} 手動排氣。",
                f"I verified zero, line preparation and manual priming of {inlets}.") if used else
              T("已確認幫浦歸零及管路預充。", "I verified zero position and line preparation."))
    return [
        ("routing", T("已確認孔位、管路、試劑餘量與廢液空間。", "I verified ports, tubing, supply and waste capacity.")),
        ("primed", primed),
        ("pulsed", T("已核對置換量，了解低於 60 µL/min 採脈衝輸送。", "I reviewed displacement and pulses below 60 µL/min.")),
    ]


def _review_text(T, wiring, p, plan):
    """Describe the actual snapshot reviewed, never the draft behind the dialog."""
    h, exp = p["hardware"], p.get("experiment") or {}
    prime = bool(plan.get("strokes"))
    parts = [p["name"], f"{T('實驗', 'Experiment')}  {exp.get('id') or '—'}    ·    "
             f"{T('晶片', 'Chip')}  {exp.get('chipId') or '—'}    ·    "
             f"{T('操作者', 'Operator')}  {exp.get('operator') or '—'}"]
    if exp.get("notes"):
        parts.append(exp["notes"])
    parts.append(T("兩個獨立 USB 轉接器", "Separate USB adapters") if wiring == "isolated" else
                 T("共用 RS485 匯流排", "Shared RS485 bus") if wiring == "shared" else
                 T("尚未確認接線", "Unconfirmed wiring"))
    for device, name in (("pump", T("幫浦", "Pump")), ("valve", T("切換閥", "Valve"))):
        endpoint = h[device]
        parts.append(f"{name}    {endpoint['port'] or '—'}     ID {endpoint['address']}     {endpoint['baudrate']} Bd")
    parts += [T("啟動時重新核對 USB 配對。", "USB bindings will be checked again on start.") if h.get("usbPairing")
              else T("無 USB 配對紀錄，請核對實體接線。", "No saved USB pairing. Verify both connections."),
              f"{T('可用容量', 'Usable capacity')}    {fmt(h['usableCapacityUl'])} µL",
              f"{T('預估時間', 'Estimated time')}    {clock(plan['totalSeconds'])}   " +
              T("不含切閥、通訊與人工確認。", "Excludes switching, communication and manual checks.")]
    if prime:
        parts += [T("分段排往 P8。柱塞行程量不等於實際排液量。", "P8 only. Piston travel does not measure liquid discharge."),
                  T("各段行程 (µL)    ", "Strokes (µL)    ") + " + ".join(map(fmt, plan["strokes"]))]
    else:
        parts.append(f"{T('新試劑','New dose')}  {fmt(plan['totalDoseUl'])} µL   ·   "
                     f"{T('前段置換','Displacement')}  {fmt(plan['totalTransitionUl'])} µL")
    parts += [f"{T('直接排廢','Direct waste')}   {fmt(plan['totalWasteUl'])} µL",
              "", T("孔位與預估用量  ·  未填餘量須人工確認", "Port requirements  ·  Check unknown balances manually")]
    roles = dict(chip=T("晶片", "Chip"), wash=T("清洗", "Wash"), waste=T("廢液", "Waste"),
                 reagent=T("試劑", "Reagent"), unused=T("未使用", "Unused"))
    for port, amount, balance in _requirements(p, plan):
        i = port["id"]
        suffix = ""
        if amount:
            available = T("可用空間", "Free space") if port["role"] == "waste" else T("可用", "Available")
            shown = f"{fmt(balance)} µL" if balance is not None else T("待確認", "Unconfirmed")
            suffix = f"     {T('預計','Required')} {fmt(amount)} µL   /   {available} {shown}"
            if balance is not None and amount > balance:
                suffix += T("  【不足】", "  [Insufficient]")
        parts.append(f"P{i}    {roles[port['role']]}    {port['name']}{suffix}")
    parts.extend(["", T("逐步核對", "Step review")])
    for i, s in enumerate(p["steps"], 1):
        kind = s["type"]
        if kind == "infuse":
            detail = (f"P{s['sourcePort']} → P{s['chipPort']}   "
                      f"{T('置換','Displace')} {fmt(s['transitionUl'])} + {T('新液','new')} {fmt(s['volumeUl'])} µL")
            if s.get("conditioningCycles"):
                detail += f"   {T('預洗','Condition')} {fmt(s['conditioningUl'])} µL × {s['conditioningCycles']} → P{s['wastePort']}"
        elif kind == "wash":
            detail = f"P{s['washPort']} → P{s['wastePort']}   {fmt(s['volumeUl'])} µL × {s['cycles']}"
        elif kind == "prime":
            detail = f"P{s['sourcePort']} → P8   {fmt(s['volumeUl'])} µL"
        elif kind == "wait":
            detail = f"{T('等待','Wait')}   {fmt(s['durationSec'])} s    {s.get('label', '')}"
        else:
            detail = f"{T('人工確認','Checkpoint')}   {s['label']}"
        if kind in ("infuse", "wash", "prime"):
            detail += (f"    {T('吸 / 排','Draw / deliver')}   {fmt(s.get('aspirateFlowUlMin', s['flowUlMin']))}"
                       f" / {fmt(s['flowUlMin'])} µL/min")
            if s["flowUlMin"] < 60:
                detail += f"    {T('脈衝','Pulses')} {fmt(s.get('pulseVolumeUl', 1))} µL"
        parts.append(f"{i:02d}    {detail}")
    return "\n".join(parts)


def review(app, project, plan):
    """Require separate, fresh confirmations for this run, never for later runs."""
    T = app.T
    prime = bool(plan.get("strokes"))
    text = _review_text(T, app.wiring, project, plan)
    checks = _checks(T, project, prime)
    shortage = _shortages(project, plan)
    if not prime:
        notice = (T("此版本的流程已完整模擬。", "This revision completed simulation.") if app.simulated(project)
                  else T("此版本的流程尚無相符的完整模擬紀錄。", "No matching completed simulation for this revision."))
        text = notice + "\n" + text
    title = T("實機分段排氣前核對", "Hardware priming review") if prime else T("實機執行前核對", "Hardware run review")
    dialog = tk.Toplevel(app.root, bg=WHITE)
    dialog.title(title)
    dialog.transient(app.root)
    dialog.minsize(min(580, dialog.winfo_screenwidth()-40), min(420, dialog.winfo_screenheight()-90))
    body = tk.Frame(dialog, padx=18, pady=14, bg=WHITE)
    body.pack(fill="both", expand=True)
    label(body, title, size=14, color=RED, bold=True).pack(anchor="w")
    label(body, T("按下啟動會操作實體設備。關閉此視窗可取消。",
                  "Start controls real devices. Close this dialog to cancel."), color=AMBER).pack(anchor="w")
    if shortage:
        label(body, T("餘量或廢液空間不足，請核對存量。", "Insufficient supply or waste space. Check inventory. ")
              + " / ".join(shortage), color=RED, bold=True).pack(anchor="w")
    result = None
    flags = {key: tk.BooleanVar(dialog, False) for key, _ in checks}

    def accept():
        nonlocal result
        if not shortage and all(v.get() for v in flags.values()):
            result = {k: v.get() for k, v in flags.items()}
            dialog.destroy()

    actions = tk.Frame(body, bg=WHITE)
    actions.pack(side="bottom", fill="x", pady=(10, 0))
    start = button(actions, T("啟動實機排氣", "Start hardware priming") if prime else
                   T("啟動實機", "Start hardware"), accept, "danger", state="disabled")
    start.pack(side="right")
    cancel = button(actions, T("取消", "Cancel"), dialog.destroy)
    cancel.pack(side="right", padx=8)

    def enable():
        start.configure(state="normal" if not shortage and all(v.get() for v in flags.values()) else "disabled")

    for key, caption in reversed(checks):
        ttk.Checkbutton(body, text=caption, variable=flags[key], command=enable).pack(side="bottom", anchor="w", pady=3)
    area = tk.Frame(body, bg=WHITE)
    area.pack(fill="both", expand=True, pady=10)
    summary = tk.Text(area, width=76, height=14, font=(FONT, 10), padx=12, pady=8, spacing3=3,
                      bg=PALE, fg=INK, wrap="word", relief="flat")
    bar = ttk.Scrollbar(area, orient="vertical", command=summary.yview)
    summary.configure(yscrollcommand=bar.set)
    bar.pack(side="right", fill="y")
    summary.pack(fill="both", expand=True)
    summary.insert("end", text)
    summary.configure(state="disabled")
    dialog.bind("<Escape>", lambda e: dialog.destroy())
    dialog.update_idletasks()
    width = min(max(dialog.winfo_reqwidth(), 680), dialog.winfo_screenwidth()-36)
    height = min(max(dialog.winfo_reqheight(), 570), dialog.winfo_screenheight()-90)
    dialog.geometry(f"{width}x{height}+{(dialog.winfo_screenwidth()-width)//2}+{(dialog.winfo_screenheight()-height)//2}")
    dialog.grab_set()
    cancel.focus_set()
    dialog.wait_window()
    return result


def build(app, parent):
    T = app.T
    states = dict(idle=T("待機", "Idle"), preflight=T("啟動檢查", "Preflight"),
                  running=T("執行中", "Running"), stopping=T("停止處理中", "Stopping"),
                  stopped=T("流程已中止", "Run stopped"), completed=T("流程完成", "Completed"),
                  fault=T("異常中斷", "Fault"), interrupted=T("中斷", "Interrupted"))
    phases = dict(select=T("切換閥位", "Switching"), preparation=T("吸液", "Filling"),
                  delivery=T("注入", "Delivery"), pulse_on=T("脈衝排液", "Pulse"),
                  pulse_off=T("脈衝間隔", "Pulse interval"), checkpoint=T("等待人工確認", "Checkpoint"),
                  wait=T("等待", "Waiting"), wash=T("清洗至廢液", "Wash to waste"),
                  prime=T("分段排氣", "Priming"), conditioning=T("試劑預洗", "Conditioning"))
    panel = card(parent)
    panel.pack(fill="x", pady=(0, 10))
    top = row(panel)
    title = label(top, "", 13, INK, True)
    title.pack(side="left")
    stop = button(top, T("停止", "Stop"), app.stop, "danger")
    pause = button(top, "", app.pause)
    speed = combo(top, ["1×", "5×", "10×", "30×", "60×", "120×"], f"{app.sim_speed:g}×", 7)
    speed.bind("<<ComboboxSelected>>", lambda e: setattr(app, "sim_speed", float(speed.get().rstrip("×"))))
    start = button(top, T("實機核對", "Review hardware"), lambda: app.start(app.project))
    simulate = button(top, T("開始模擬", "Simulate"), lambda: app.simulate(app.project), "primary")
    recover = button(top, T("中斷核對", "Review interruption"), lambda: app.go("setup"), "danger")
    def back_to_priming():
        last = app.live().get("projectSnapshot") or {}
        steps = last.get("steps") or []
        if (len(steps) == 1 and steps[0].get("type") == "prime" and
                all(last.get(k) == app.project.get(k) for k in ("ports", "hardware"))):
            app.return_prime = deepcopy(steps[0])
        app.tube_view = "prime"
        app.go("tubing")

    back = button(top, T("返回排氣設定", "Back to priming"), back_to_priming, "primary")
    edit = button(top, T("編輯主流程", "Edit protocol"), lambda: app.go("protocol"))
    subtitle = label(panel, "", 10, MUTED, wraplength=750)
    subtitle.pack(fill="x")

    pending = [None]

    def approve():
        now = app.live()
        item = now.get("checkpoint")
        if (pending[0] and item and now.get("state") == "running" and
                pending[0] == (now.get("runId"), item.get("stepId"))):
            pending[0] = None
            accept.configure(state="disabled")
            app.confirm_step()

    gate = tk.Frame(panel, bg="#fff4df", padx=10, pady=6)
    accept = button(gate, T("確認並繼續", "Confirm and continue"), approve, "primary")
    accept.pack(side="right")
    question = label(gate, "", bold=True, color=AMBER, wraplength=520)
    question.pack(side="left", fill="x", expand=True)
    meter = row(panel, pady=8)
    meters = []
    for i in range(4):
        cell = tk.Frame(meter, bg=WHITE)
        cell.grid(row=0, column=i, sticky="ew")
        meter.columnconfigure(i, weight=1, uniform="metric")
        key = label(cell, "", 9, MUTED)
        key.pack(anchor="w")
        value = label(cell, "", 14, INK, True)
        value.pack(anchor="w")
        meters.append((key, value))
    diagram = FlowView(panel, app)
    info = label(panel, "", 9, MUTED, wraplength=760)
    info.pack(fill="x", pady=(5, 0))
    alert = label(panel, "", 10, RED, wraplength=760)
    alert.pack(fill="x")
    events = card(parent, T("最近事件", "Recent events"))
    events.pack(fill="x")
    log = label(events, "", 9, MUTED, wraplength=760)
    log.pack(fill="x")
    previous = [None, None]

    def tick():
        if not panel.winfo_exists():
            return
        s = app.live()
        p = s.get("projectSnapshot") or app.project
        sim = s.get("mode") == "simulation"
        state = s.get("state", "idle")
        operating = state in ("running", "preflight", "stopping")
        locked = bool(s.get("recoveryRequired") or app.status.get("recoveryRequired"))
        active_sim = bool(app.sim) and sim and operating
        steps = p.get("steps") or []
        is_prime = bool(s.get("primeCount")) or (len(steps) == 1 and steps[0].get("type") == "prime")
        mismatch = not is_prime and p != app.project and not operating
        buttons = (operating, active_sim, locked, is_prime, mismatch)
        if previous[0] != buttons:
            previous[0] = buttons
            for widget in (start, simulate, pause, stop, speed, recover, back, edit):
                widget.pack_forget()
            if operating:
                stop.pack(side="right")
                if active_sim:
                    pause.pack(side="right", padx=8)
                    speed.pack(side="right")
            elif is_prime or mismatch:
                if locked:
                    recover.pack(side="right")
                elif is_prime:
                    back.pack(side="right")
                edit.pack(side="right", padx=8)
            else:
                (recover if locked else start).pack(side="right")
                simulate.pack(side="right", padx=8)
                speed.pack(side="right")
        stop.configure(state="disabled" if state == "stopping" else "normal")
        mode = T("模擬", "Simulation") if sim else T("實機", "Hardware") if state != "idle" else T("執行監看", "Monitor")
        if is_prime:
            mode = T("排氣模擬", "Priming simulation") if sim else T("實機排氣", "Hardware priming")
        stage = states.get(state, state)
        if is_prime and state == "completed":
            stage = T("已完成", "Completed")
        if active_sim and s.get("paused") and not s.get("checkpoint"):
            stage = T("暫停", "Paused")
        title.configure(text=f"{mode}   ·   {stage}", fg=RED if state in ("fault", "stopping") else BLUE if sim else TEAL)
        pause.configure(text=T("繼續模擬", "Resume") if s.get("paused") else
                        T("等待步驟結束", "Pause pending") if s.get("pauseRequested") else T("步驟後暫停", "Pause after step"),
                        state="disabled" if s.get("checkpoint") or s.get("pauseRequested") else "normal")
        cp = s.get("checkpoint") if state == "running" else None
        if cp:
            pending[0] = (s.get("runId"), cp.get("stepId"))
            question.configure(text=T("人工確認   ", "Checkpoint   ") + cp.get("label", ""))
            accept.configure(state="normal")
            if not gate.winfo_manager():
                gate.pack(fill="x", before=meter)
        else:
            pending[0] = None
            gate.pack_forget()
        idx = next((i for i, step in enumerate(steps, 1) if step["id"] == s.get("stepId")), None)
        prime = s.get("primeCount")
        phase = phases.get(s.get("phase"), "") if operating else ""
        if pulse_summary(s, app.sim_speed):
            phase = T("高速模擬", "Fast simulation")
        elif phase and s.get("pulseIndex") and s.get("phase") in ("pulse_on", "pulse_off"):
            phase += f"  #{s['pulseIndex']}"
        if phase and s.get("deliveryStage") in ("transition", "formal"):
            phase += T(" · 置換", " · Displacement") if s["deliveryStage"] == "transition" else T(" · 新液", " · Dose")
        step = f"{idx or '—'} / {len(steps)}" if not prime else f"{s.get('primeIndex', '—')} / {prime}"
        subtitle.configure(text="   ·   ".join(v for v in (p.get("name"), phase) if v))
        vals = [(T("已用時間", "Elapsed"), clock(s.get("elapsedSeconds") or 0)),
                (T("行程", "Stroke") if prime else T("步驟", "Step"), step),
                (T("累計行程量", "Stroke total") if prime else T("新試劑估計量", "Dose estimate"),
                 fmt(s.get("primeDischargedUl" if prime else "formalVolumeUl")) + " µL"),
                (T("本段行程量", "Stroke size") if prime else T("前段置換量", "Displacement"),
                 fmt(s.get("primeStrokeUl" if prime else "displacedVolumeUl")) + " µL")]
        for (k, v), (name, val) in zip(meters, vals):
            k.configure(text=name)
            v.configure(text=val)
        diagram.update(s, p)
        if sim:
            hint = T("模擬估算，未連接設備。箭頭只示意方向，移動速度不代表流率。", "Simulation only. Arrow speed does not represent flow rate. No device access.")
        elif state == "idle":
            hint = T("尚未啟動。模擬不會操作設備。", "Idle. Simulation does not operate hardware.")
        else:
            hint = T("箭頭顯示指令方向，閥位取自回讀。無法確認實際流量或停機。",
                     "Arrows indicate commands. Valve position is read back. Position does not establish flow or a physical stop.")
            if operating:
                hint += f"   {T('回讀時間差','Readback age')}   {T('幫浦','Pump')} {fmt(s.get('pumpAgeSeconds'))} s  ·  {T('閥','Valve')} {fmt(s.get('valveAgeSeconds'))} s"
        info.configure(text=hint)
        warnings = []
        if locked:
            warnings.append(T("實機鎖定。請前往設備設定核對中斷狀態。", "Hardware locked. Review the interruption in device settings."))
        if state in ("stopped", "fault", "stopping") and not sim:
            warnings.append(T("請核對實際停機狀態。", "Verify the physical stop."))
            if s.get("stopAcknowledged"):
                warnings.append(T("已收到 STOP 回覆。", "STOP acknowledged."))
            elif s.get("stopAttempted") and state != "stopping":
                warnings.append(T("未確認 STOP 回覆。", "STOP unconfirmed."))
        if mismatch:
            warnings.append(T("此結果屬於其他版本，請返回編輯器核對目前草稿。",
                              "Result for a different revision. Review the current draft in the editor."))
        if is_prime:
            inlets = tubing.chip_ports(p)
            note = (T(f"{inlets} 需另行手動排氣。", f"Prime {inlets} manually.") if inlets else
                    T("尚未設定晶片入口。", "No chip inlet configured."))
            warnings.append(T("行程量無法判斷是否有空氣。", "Stroke volume cannot detect air. ") + note)
        if not sim and state == "running" and not s.get("sleepProtected"):
            warnings.append(T("電腦休眠防護未啟用。", "Sleep protection is unavailable."))
        for key in ("error", "stopError", "storageError", "powerWarning"):
            if s.get(key):
                warnings.append(error_message(app.lang, s[key]))
        alert.configure(text="  ".join(warnings))
        lines = []
        for ev in reversed((s.get("events") or [])[-5:]):
            msg = ev.get("message") or ev.get("label") or ev.get("kind") or "—"
            lines.append(clock(ev.get("elapsedSeconds") or ev.get("simulationSeconds") or 0) + "    " + str(msg))
        log.configure(text="\n".join(lines) or T("尚無事件", "No events yet"))

    tick()
    app.on_tick(tick)
    return diagram
