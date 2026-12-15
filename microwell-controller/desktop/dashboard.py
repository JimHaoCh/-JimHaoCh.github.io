"""Read-only draft and preparation review. Shortcuts never start equipment."""
import sysconfig

from desktop import model, tools
from desktop.widgets import (tk, ttk, card, row, label, button, fmt, clock,
                             TEAL, BLUE, MUTED, AMBER, RED, INK, LINE)


def balances(project, plan):
    """Use the same port demand as the inventory tool, including direct waste."""
    demand = tools.budget(plan)
    result = []
    for port in sorted(project["ports"], key=lambda p: p["id"]):
        pid = port["id"]
        amount = demand.get(pid)
        if not amount:
            continue
        stock = project.get("inventory", {}).get(str(pid), {})
        free = None
        if stock.get("availableUl") is not None and all(stock[k] == port[k] for k in ("name", "role")):
            free = stock["availableUl"] - (stock.get("reserveUl") or 0) - amount
        result.append((port, amount, free))
    return result


def gaps(project, plan):
    tubing = project["hardware"].get("tubing") or model.default_tubing()
    used = {a["portId"] for a in plan["actions"] if a["type"] == "select"}
    missing = [f"P{pid}" for pid in sorted(used) if tubing["portsCm"].get(str(pid)) is None]
    if used and tubing.get("commonCm") is None:
        missing.insert(0, "COM")
    infusions = [s for s in project["steps"] if s["type"] == "infuse"]
    uncovered = {}
    for kind in ("dead", "flow"):
        logs = project.get("calibration", {}).get(kind, [])
        uncovered[kind] = [s["id"] for s in infusions if not any(tools.matches(project, s, r) for r in logs)]
    return missing, infusions, uncovered


def observations(project, records):
    _, latest, _ = tools.acceptance_view(project, records)
    return [latest.get(kind, "pending") for kind in ("connection", "position", "stop")]


def _short(text, limit):
    return text if len(text) <= limit else text[:limit-1] + "…"


def build(app, parent):
    T, p = app.T, app.project
    h = p["hardware"]
    exp = p.get("experiment") or {}
    runtime = sysconfig.get_platform()
    cpu = {"win32": "x86", "win-amd64": "x64", "win-arm64": "ARM64"}.get(runtime, runtime)
    summary = card(parent)
    summary.pack(fill="x", pady=(0, 10))
    top = row(summary, pady=0)
    label(top, _short(p["name"], 25), size=14, bold=True).pack(side="left")
    button(top, T("編輯流程", "Edit protocol"), lambda: app.go("protocol"), "primary").pack(side="right")
    button(top, T("實驗歷史", "Run history"), lambda: app.go("history")).pack(side="right", padx=8)
    desc = "   ·   ".join(x for x in (exp.get("id"), exp.get("chipId"), exp.get("operator")) if x)
    label(top, _short(desc, 26), color=MUTED).pack(side="left", padx=12)
    try:
        plan = model.plan(p)
        usage = balances(p, plan)
        missing, doses, uncovered = gaps(p, plan)
    except ValueError as exc:
        label(summary, T("請先檢查流程。", "Check the protocol. ") + str(exc),
              color=AMBER, wraplength=750).pack(anchor="w", pady=8)
        startup(app, parent, cpu)
        return

    metrics = row(summary, pady=(8, 4))
    for idx, (name, metric, color) in enumerate((
        (T("預計新液量", "Target dose"), fmt(plan["totalDoseUl"]) + " µL", TEAL),
        (T("前段置換", "Displacement"), fmt(plan["totalTransitionUl"]) + " µL", BLUE),
        (T("直接排廢", "Direct waste"), fmt(plan["totalWasteUl"]) + " µL", INK),
        (T("流程估時", "Est. duration"), clock(plan["totalSeconds"]), INK))):
        metrics.columnconfigure(idx, weight=1, uniform="kpi")
        label(metrics, name, color=MUTED).grid(row=0, column=idx, sticky="w")
        label(metrics, metric, size=15, bold=True, color=color).grid(row=1, column=idx, sticky="w")
    flags = {w["code"] for w in plan["warnings"]}
    estimate = str(len(p["steps"])) + T(" 步  ·  未計切閥、通訊及人工確認時間",
                                        " steps  ·  Excludes switching, communication and manual checks")
    if "LOW_FLOW_PULSED" in flags:
        estimate += T("  ·  含低流率脈衝", "  ·  Includes pulsed delivery")
    label(summary, estimate, color=MUTED, size=9, wraplength=780).pack(anchor="w")

    def open_page(key):
        if key in ("stock", "dead", "flow"):
            app.tool_tab = key
            if uncovered.get(key):
                app.selected_step_id = uncovered[key][0]
            key = "tools"
        elif key == "tubing":
            app.tube_view = "all"
        app.go(key)

    body = row(parent, pady=0)
    body.columnconfigure(0, weight=1, uniform="sides")
    body.columnconfigure(1, weight=1, uniform="sides")
    supply = card(body, T("各孔預計用量  ·  µL", "Port demand  ·  µL"))
    supply.grid(row=0, column=0, sticky="nsew", padx=(0, 5))
    checks = card(body, T("執行前核對", "Before a run"))
    checks.grid(row=0, column=1, sticky="nsew", padx=(5, 0))

    if not usage:
        label(supply, T("沒有吸液或直接排廢。", "No draw or direct waste."), color=MUTED).pack(anchor="w")
    peak = max((n for _, n, _ in usage), default=1)
    for port, amount, free in usage:
        line = row(supply, pady=(4, 0))
        color = BLUE if port["role"] == "wash" else AMBER if port["role"] == "waste" else TEAL
        label(line, "P" + str(port["id"]), bold=True, color=color).pack(side="left")
        label(line, _short(port["name"], 10), color=MUTED).pack(side="left", padx=5)
        balance = (T("待核對", "Unchecked") if free is None else
                   T("不足 ", "Short ") + fmt(-free) if free < 0 else T("餘 ", "Left ") + fmt(free))
        label(line, balance, color=AMBER if free is None else RED if free < 0 else TEAL,
              size=9).pack(side="right")
        label(line, fmt(amount), bold=True).pack(side="right", padx=8)
        track = tk.Frame(supply, height=4, bg=LINE)
        track.pack(fill="x", pady=(1, 3))
        tk.Frame(track, bg=color).place(relwidth=amount / peak, relheight=1)
    label(supply, T("餘量已扣保留量。廢液欄為可用空間。排氣與晶片流出液另計。",
                    "Balance excludes reserves. Waste shows free space. Priming and chip effluent are separate."),
          size=9, color=MUTED, wraplength=346).pack(anchor="w", pady=6)
    button(supply, T("核對試劑與廢液", "Check inventory"), lambda: open_page("stock")).pack(anchor="w")

    def check(caption, note, key, color):
        line = row(checks, pady=2)
        button(line, caption, lambda: open_page(key), width=15).pack(side="left")
        label(line, note, color=color, size=9, wraplength=200).pack(side="left", padx=(8, 0))

    recovery = app.status.get("recoveryRequired")
    ports = [h[k]["port"].strip() for k in ("pump", "valve")]
    if recovery:
        serial_note = T("中斷待復原", "Recovery required")
    elif not all(ports) or flags & {"SHARED_ADDRESS", "SHARED_BAUDRATE"}:
        serial_note = T("請核對通訊設定", "Check connections")
    else:
        serial_note = " / ".join(_short(port, 12) for port in ports) + T("  ·  待讀取", "  ·  Not polled")
    check(T("設備設定", "Devices"), serial_note, "setup", RED if recovery else AMBER)
    if flags & {"HARDWARE_VOLUME_RESOLUTION", "HARDWARE_FLOW_RESOLUTION"}:
        check(T("流程編輯", "Protocol"), T("部分參數僅供模擬", "Simulation-only settings"), "protocol", RED)
    needs = [T("共用管", "Common") if key == "COM" else key for key in missing]
    check(T("管長", "Tubing"), T("缺 ", "Missing ") + ", ".join(needs) if needs else
          T("無缺漏", "No gaps"), "tubing", AMBER if needs else TEAL)
    for kind, title in (("dead", T("置換校正", "Displacement")), ("flow", T("流量校正", "Flow rate"))):
        count = len(doses) - len(uncovered[kind])
        value = f"{count} / {len(doses)}" + T(" 步有相符紀錄", " matched") if doses else T("無注入步驟", "No infusions")
        check(title, value, kind, AMBER if uncovered[kind] else MUTED)
    _, latest, skipped = tools.acceptance_view(p, app.data.get("acceptance", []))
    observed = list(latest.values())
    results = f"{observed.count('pass')} / 3" + T(" 人工驗收通過", " manual passes")
    if "fail" in observed:
        results += "  ·  " + str(observed.count("fail")) + T(" 項未通過", " failed")
    if skipped:
        results += T(f"  ·  略過 {skipped} 筆異常紀錄", f"  ·  {skipped} invalid records excluded")
    check(T("實機驗收", "Device tests"), results, "acceptance",
          RED if "fail" in observed else AMBER if skipped or observed.count("pass") < 3 else TEAL)
    if doses:
        inlets = ", ".join("P" + str(i) for i in sorted({s["chipPort"] for s in doses}))
        label(checks, inlets + T(" 入口需另行排氣，請手動確認。", " · Confirm inlet priming manually."),
              color=AMBER, size=9, wraplength=355).pack(anchor="w", pady=(6, 0))

    startup(app, parent, cpu)


def startup(app, parent, cpu):
    T = app.T
    footer = row(parent, pady=8)
    pinned = tk.BooleanVar(footer, value=bool(app.data.get("home")))
    def pin():
        prev = bool(app.data.get("home"))
        app.data["home"] = pinned.get()
        if app.persist() is False:
            app.data["home"] = prev
            pinned.set(prev)
    ttk.Checkbutton(footer, variable=pinned, command=pin,
                    text=T("啟動時顯示總覽", "Show overview at startup")).pack(side="left")
    label(footer, cpu + T("   ·   本頁未查詢設備", "   ·   No device queries on this page"),
          color=MUTED, size=9).pack(side="right")
