"""Native device settings. No enumeration, serial I/O or recovery on page load."""
from copy import deepcopy
from datetime import datetime
import json
import re
from tkinter import messagebox, filedialog
from desktop import diagnostics, storage

import executor
import hardware
from desktop.model import BAUDRATES, validate
from desktop.widgets import (tk, ttk, card, row, label, button, entry, combo, fmt,
                             MUTED, TEAL, RED, AMBER, INK, BG)


DEVICES = ("pump", "valve")


def _english(zh, en):
    return en


def connection_guard(config, wiring, device, T=_english):
    """A single device may be queried on an isolated adapter with the other port blank."""
    if wiring not in ("isolated", "shared") or device not in DEVICES:
        raise ValueError(T("請先確認 RS485 接線方式。", "Choose the physical RS485 wiring."))
    endpoint = config[device]
    port = endpoint["port"].strip()
    if not port:
        raise ValueError(T("請先選擇此設備的串列埠。", "Select this device's serial port first."))
    if wiring == "shared" or all(config[k]["port"].strip() for k in DEVICES):
        executor.validate_connection(config, wiring)
    address, rate = endpoint["address"], endpoint["baudrate"]
    # Construction checks bounds without opening a serial port.
    hardware.RTUClient(port, address, rate)
    return dict(port=port, address=address, baudrate=rate)


def _pair(config, T):
    """Match USB adapters by read-only device identity, never by enumeration order."""
    found = hardware.enumerate_ports()
    usb = [x["port"] for x in found if (x.get("vid") is not None and x.get("pid") is not None)
           or re.match(r"^USB\b", x.get("hardware_id") or "", re.I)]
    selected = [config[k]["port"].strip() for k in DEVICES]
    if len(usb) == 2 and (config.get("usbPairing") or not any(selected)):
        selected = usb
    remaining = {p.casefold() for p in selected}
    if len(remaining) != 2 or not all(selected):
        raise ValueError(T("請選擇兩個不同的串列埠。", "Select two different serial ports."))
    binding = hardware.pair_adapters(config["pump"], config["valve"], selected)
    for key in DEVICES:
        item = binding[key]
        port = item["port"].casefold()
        if port not in remaining or any(item[x] != config[key][x] for x in ("address", "baudrate")):
            raise ValueError(T("設備識別不符，請分別核對。", "Unexpected device identity. Verify each device."))
        remaining.remove(port)
    return binding


def _describe(config, T):
    lines = []
    for key, title in zip(DEVICES, (T("幫浦", "Pump"), T("切換閥", "Valve"))):
        d = config.get(key) or {}
        pairs = config.get("usbPairing")
        a = pairs.get(key) if isinstance(pairs, dict) else None
        if not isinstance(a, dict):
            a = {}
        text = f"{title}   {d.get('port') or '—'}   ID {d.get('address')}   {d.get('baudrate')} Bd"
        if a:
            text += f"   USB {a.get('serial_number') or '—'}  @ {a.get('location') or '—'}"
            text += f"   VID/PID {a.get('vid')}/{a.get('pid')}   {a.get('hardware_id') or ''}"
        lines.append(text)
    return "\n".join(lines)


def _recovery(app, parent, ready):
    T, status = app.T, app.status
    run_id = status.get("runId")
    config = executor.connection_details(app.project["hardware"])
    original = status.get("interruptedConnection")
    changed = original is not None and original != config
    lost_pair = original and original.get("usbPairing") and not config.get("usbPairing")
    block = card(parent, T("中斷後核對", "Interrupted run review"),
                 T("下列為歷史讀值。核對不會自動歸零、續跑或補液。",
                   "Historical readings only. Verification never homes, resumes or refills."))
    block.pack(fill="x", pady=(0, 10))
    stopped = (T("收到 STOP 回覆", "STOP acknowledged") if status.get("stopAcknowledged")
               else T("未嘗試 STOP", "STOP not attempted") if status.get("stopAttempted") is False
               else T("STOP 寫入已阻擋", "STOP write blocked") if status.get("stopWritePrevented")
               else T("STOP 回覆未知", "STOP unconfirmed"))
    info = [f"{stopped}    ·    {T('實際停止狀態待確認','Physical stop unconfirmed')}",
            f"{T('執行編號','Run ID')}  {run_id or '—'}",
            f"{T('最後回讀','Last readings')}   {fmt(status.get('pumpPositionUl'))} µL    P{status.get('valvePort') or '—'}"]
    for key, caption in (("interruptedMotion", T("中斷動作", "Interrupted motion")),
                         ("interruptedPort", T("中斷孔位", "Interrupted port")),
                         ("lastPlannedMotion", T("最後計畫動作，執行狀態未知", "Last plan, execution unknown")),
                         ("lastPlannedPort", T("最後計畫孔位", "Last planned port")),
                         ("phase", T("階段", "Phase")), ("faultDevice", T("異常設備", "Fault source")),
                         ("stopRequestedAt", T("停止請求", "STOP request")),
                         ("stopResultAt", T("停止結果", "STOP result")),
                         ("stopError", T("停止異常", "STOP error")), ("error", T("原因", "Cause"))):
        if status.get(key) is not None:
            info.append(f"{caption}   {status[key]}")
    if changed:
        info.extend([T("原接線", "Previous connections"), _describe(original, T)])
    if not original:
        info.append(T("無原始設定，請核對兩條線材標記和設備。", "No original settings. Verify both cable labels and devices."))
    info.extend([T("目前接線", "Current connections"), _describe(config, T)])
    label(block, "\n".join(info), color=AMBER, wraplength=760).pack(fill="x")
    confirm = tk.BooleanVar(block)
    change = tk.BooleanVar(block)
    if lost_pair:
        label(block, T("原設定已配對，請先重新配對兩個 USB。", "Pair both USB adapters again before recovery."),
              color=RED).pack(anchor="w")
    elif changed:
        ttk.Checkbutton(block, variable=change, text=T("連線資料有變動，我已重新核對兩台設備。",
                                                      "I verified both devices after the connection change.")).pack(anchor="w")
    ttk.Checkbutton(block, variable=confirm, text=T("已確認兩台設備實際停止、流路正確且幫浦已歸零。",
                                                   "I verified both devices stopped, routing is correct and the pump is at zero.")).pack(anchor="w")

    def recover():
        if not ready():
            return
        if lost_pair or not confirm.get() or (changed and not change.get()):
            app.error(T("請完成上述核對。", "Complete the checks above."))
            return
        confirm.set(False)
        change.set(False)
        wiring = app.wiring

        def work():
            latest = app.runner.snapshot()
            if latest.get("runId") != run_id or not latest.get("recoveryRequired"):
                raise ValueError(T("中斷紀錄已變動，請重新檢查。", "Interruption changed. Review again."))
            for device in DEVICES:
                connection_guard(config, wiring, device, T)
            return app.runner.recover(config, wiring, True, connection_confirmed=changed)

        def done(state):
            if state.get("state") != "idle" or state.get("recoveryRequired") is not False:
                app.error(T("設備仍處於鎖定狀態。", "Recovery is still required."))
                return
            app.status = state
            app.refresh()
            app.notify(T("唯讀核對通過。重新執行前請檢查流程。", "Checks passed. Review the protocol before starting."))
        app.io(work, done)

    def export():
        if app.busy():
            return
        path = filedialog.asksaveasfilename(parent=app.root, defaultextension=".json",
                                           initialfile=f"Microwell-{run_id}.json", filetypes=[("JSON", "*.json")])
        if path:
            def save():
                record = app.runner.archive(run_id)
                dest = storage.require_export_path(path, app.path.parent.parent)
                storage.save_file(dest, json.dumps(record, indent=2, ensure_ascii=False))
            app.io(save, lambda _: app.notify(T("已匯出中斷紀錄。", "Interruption archive exported.")))

    actions = row(block)
    button(actions, T("重新核對並解除鎖定", "Verify and unlock"), recover, "primary",
           state="disabled" if lost_pair else "normal").pack(side="left")
    if run_id:
        button(actions, T("匯出中斷紀錄", "Export interruption"), export).pack(side="left", padx=8)


def _show_diagnostic(app, panel, result):
    """Display and export exactly the captured snapshot, even after a failed read."""
    T = app.T
    device = T("幫浦", "Pump") if result["device"] == "pump" else T("切換閥", "Valve")
    when = datetime.fromisoformat(result["observed_at"]).astimezone()
    title = f"{device}  ·  {result['port']}    {result['baudrate']} Bd    {when:%H:%M:%S}"
    rows = diagnostics.describe(result, T)
    tones = dict(ok=TEAL, error=RED, warn=AMBER, value=INK)
    note = T("唯讀紀錄，不會配對或解除鎖定。讀值無法確認實際停止或流路。",
             "Read only. No pairing or unlock. Readings cannot verify a physical stop or routing.")

    def copy():
        lines = [title, *(f"{key}    {value}" for key, value, _ in rows), note]
        app.root.clipboard_clear()
        app.root.clipboard_append("\n".join(lines))
        app.notify(T("已複製本次診斷摘要。", "Diagnostic summary copied."))

    def export():
        if app.busy():
            return
        filename = f"Microwell-{result['device']}-{when:%Y%m%d-%H%M%S}.json"
        path = filedialog.asksaveasfilename(parent=app.root, defaultextension=".json",
                                           initialfile=filename, filetypes=[("JSON", "*.json")])
        if not path:
            return
        def save():
            dest = storage.require_export_path(path, app.path.parent.parent)
            storage.save_file(dest, json.dumps(result, ensure_ascii=False, indent=2) + "\n")
        app.io(save, lambda _: app.notify(T("已匯出本次診斷與原始通訊資料。", "Diagnostic and raw frames exported.")))

    actions = row(panel, pady=(0, 6))
    label(actions, title, 11, INK, True).pack(side="left")
    button(actions, T("匯出診斷", "Export diagnostic"), export, "primary").pack(side="right")
    button(actions, T("複製摘要", "Copy summary"), copy).pack(side="right", padx=6)
    fields = row(panel, pady=0)
    fields.columnconfigure(1, weight=1)
    for i, (name, value, level) in enumerate(rows):
        label(fields, name, 9, MUTED).grid(row=i, column=0, sticky="w", padx=(0, 18), pady=2)
        label(fields, value, 10, tones[level], name.endswith("0x001D"),
              wraplength=530).grid(row=i, column=1, sticky="w")
    label(panel, note, 9, MUTED, wraplength=650).pack(anchor="w", pady=(6, 0))


def build(app, parent):
    T = app.T
    config = app.project["hardware"]
    modes = {"isolated": T("兩個獨立轉接器", "Separate adapters"), "shared": T("共用匯流排", "Shared bus")}
    roles = {"reagent": T("試劑", "Reagent"), "wash": T("清洗", "Wash"), "chip": T("晶片入口", "Chip inlet"),
             "waste": T("廢液", "Waste"), "unused": T("未使用", "Unused")}
    devices, ports = {}, {}
    initial = None

    def signature():
        controls = [mode, capacity]
        for fields in (*devices.values(), *ports.values()):
            controls.extend(fields)
        return tuple(w.get() for w in controls)

    def changed():
        return signature() != initial

    def ready():
        if app.busy():
            return False
        if changed():
            app.error(T("請先套用設定或還原變更。", "Apply or discard your changes first."))
            return False
        return True

    def guard():
        return not changed() or messagebox.askyesno(
            T("尚未套用", "Unapplied settings"),
            T("要放棄尚未套用的設備設定嗎？", "Discard unapplied device settings?"),
            parent=app.root, default=messagebox.NO)

    def save():
        if app.busy():
            return
        project = deepcopy(app.project)
        hw = project["hardware"]
        wiring = next((k for k, v in modes.items() if v == mode.get()), None)
        try:
            if not wiring:
                raise ValueError(T("請選擇接線方式。", "Select a wiring mode."))
            cap = float(capacity.get())
            if not 0 < cap <= 250:
                raise ValueError(T("可用容量須大於 0，且不超過 250 µL。", "Enter a usable capacity above 0 and at most 250 µL."))
            hw["usableCapacityUl"] = cap
            for key, (port, address, rate) in devices.items():
                if not re.fullmatch(r"[0-9]{1,3}", address.get().strip()):
                    raise ValueError(T("設備站號須為整數。", "Enter an integer device address."))
                n = int(address.get())
                if not 1 <= n <= 247 or n == 127:
                    raise ValueError(T("站號為 1–247，不可使用 127。", "Addresses must be 1–247, excluding 127."))
                hw[key].update(port=port.get().strip(), address=n, baudrate=int(rate.get()))
            if all(hw[d]["port"] for d in DEVICES):
                executor.validate_connection({k: hw[k] for k in DEVICES}, wiring)
            for p in project["ports"]:
                name, role = ports[p["id"]]
                p.update(name=name.get().strip(), role=next(k for k, v in roles.items() if v == role.get()))
            if wiring == "shared" or any(hw[k] != config[k] for k in DEVICES):
                if "usbPairing" in hw and not messagebox.askyesno(
                        T("移除原配對", "Remove previous pairing"),
                        T("變更連線會移除 USB 配對，請在執行前重新配對。要繼續嗎？",
                          "Changing connections removes USB pairing. Pair again before use. Continue?"),
                        parent=app.root, default=messagebox.NO):
                    return
                hw.pop("usbPairing", None)
            validate(project, allow_empty=True)
        except (ValueError, OverflowError) as exc:
            app.error(str(exc))
            return
        app.dirty(None)
        if not app.commit(project, wiring=wiring):
            app.dirty(guard)
            return
        app.notify(T("已套用設定。設備上的站號與鮑率沒有變更。", "Settings applied. Device addresses and baud rates were not changed."))

    def refresh_ports():
        if app.busy():
            return

        def done(available):
            if not parent.winfo_exists():
                return
            for port, _, _ in devices.values():
                port.configure(values=[p["port"] for p in available])
            report.config(text="\n".join(f"{p['port']}   {p.get('description') or ''}" for p in available)
                          or T("找不到串列埠。", "No serial ports detected."), fg=MUTED)
        app.io(hardware.enumerate_ports, done)

    def pair():
        if not ready():
            return
        if app.wiring != "isolated":
            app.error(T("請先套用兩個獨立轉接器設定。", "Apply the separate-adapter setting first."))
            return
        snapshot = deepcopy(app.project)

        def done(binding):
            if not parent.winfo_exists() or changed() or snapshot != app.project:
                app.error(T("設定已變更，請重新配對。", "Settings changed. Pair the adapters again."))
                return
            hw = snapshot["hardware"]
            for key in DEVICES:
                hw[key]["port"] = binding[key]["port"]
            hw["usbPairing"] = binding
            if app.commit(snapshot) is False:
                return
            app.notify(T("已唯讀核對並配對兩台設備。", "Identities checked and adapters paired."))
        app.io(lambda: _pair(snapshot["hardware"], T), done)

    def probe(key, compare=False):
        if not ready():
            return
        try:
            params = connection_guard(config, app.wiring, key, T)
        except ValueError as exc:
            app.error(str(exc))
            return
        for item in panel.winfo_children():
            item.destroy()
        panel.pack_forget()
        report.config(text="", fg=MUTED)
        previous = signature()

        def done(result):
            if not report.winfo_exists():
                return
            if previous != signature():
                report.config(text=T("設定已變更，請套用後重新查詢。", "Settings changed. Apply and read again."), fg=AMBER)
                return
            if compare:
                report.config(text="")
                panel.pack(fill="x", pady=(0, 4))
                _show_diagnostic(app, panel, result)
                return
            values = result["values"]
            ok = result["type_matches_expected"] and result["address_matches"] and not values["error_raw"]
            issues = []
            if not result["address_matches"]:
                issues.append(T("站號不符", "Address mismatch"))
            if not result["type_matches_expected"]:
                issues.append(T("設備類型不符，請按「唯讀比對」", "Type mismatch. Choose Compare reads"))
            if values["error_raw"]:
                issues.append(T("設備回報錯誤", "Device error"))
            message = "   ·   ".join([T("唯讀查詢完成", "Read completed"), *issues])
            suffix = "position_raw" if key == "pump" else "port_raw"
            pos = diagnostics.position_text(key, [values["current_"+suffix], values["target_"+suffix]], T)
            raw = "   ".join(f"{reg}={v}" for reg, v in result["registers"].items())
            report.config(text=f"{result['port']}   {message}    ·    {T('目前 → 目標（原始值）','Current → target (raw)')}   {pos}"
                          f"    ·    {T('錯誤碼','Error')} {values['error_raw']}\n{raw}\n"
                          + T("讀值不代表實際停止、流量或流路已確認。", "A readback does not confirm physical stop, flow or routing."),
                          fg=TEAL if ok else RED)
        read = diagnostics.diagnose if compare else hardware.read_snapshot
        app.io(lambda: read(device=key, **params), done)

    if app.status.get("recoveryRequired"):
        _recovery(app, parent, ready)

    def apply_bar(frame):
        actions = row(frame)
        button(actions, T("套用設定", "Apply settings"), save, "primary").pack(side="right")
        button(actions, T("還原變更", "Discard edits"), lambda: app.refresh() if not app.busy() else None).pack(side="right", padx=7)
        return actions

    bus = card(parent, T("設備與接線", "Devices and wiring"),
               T("先套用連線設定，再配對或查詢。開啟此頁不會搜尋或操作設備。",
                 "Apply settings before pairing or reading. Opening this page does not access devices."))
    bus.pack(fill="x", pady=(0, 10))
    top = apply_bar(bus)
    mode = combo(top, list(modes.values()), modes.get(app.wiring, ""), width=22)
    mode.pack(side="left")
    button(top, T("更新串列埠", "Refresh ports"), refresh_ports).pack(side="left", padx=6)
    button(top, T("配對兩個 USB", "Pair USB adapters"), pair).pack(side="left")

    grid = row(bus)
    for i, text in enumerate((T("設備", "Device"), "COM", T("站號", "Address"), T("鮑率", "Baud"), T("唯讀診斷", "Read only"))):
        label(grid, text, 9, MUTED).grid(row=0, column=i, padx=(0, 10), sticky="w")
    for i, (key, name) in enumerate(zip(DEVICES, (T("幫浦", "Pump"), T("切換閥", "Valve"))), 1):
        d = config[key]
        label(grid, name, bold=True).grid(row=i, column=0, sticky="w")
        fields = (combo(grid, [], d["port"], width=10, editable=True),
                  entry(grid, d["address"], width=6),
                  combo(grid, [str(r) for r in BAUDRATES], str(d["baudrate"]), width=8))
        devices[key] = fields
        for j, field in enumerate(fields, 1):
            field.grid(row=i, column=j, sticky="ew", padx=(0, 10), pady=3)
        button(grid, T("讀取", "Read"), lambda k=key: probe(k), width=-5).grid(row=i, column=4, sticky="ew", pady=3)
        button(grid, T("唯讀比對", "Compare reads"), lambda k=key: probe(k, True),
               "flat").grid(row=i, column=5, sticky="ew", padx=(5, 0), pady=3)
    grid.columnconfigure(6, weight=1)
    if config.get("usbPairing"):
        note = T("上次 USB 配對", "Last USB pairing") + "\n" + _describe(config, T)
    else:
        note = T("尚未配對。只有兩個 USB 串列埠時，兩個 COM 欄均可留白自動辨識。其餘情況請指定兩個不同的埠。",
                 "No USB pairing. Leave both COM fields blank only if there are two USB adapters. Otherwise select two different ports.")
    label(bus, note, 9, MUTED, wraplength=760).pack(fill="x")
    report = label(bus, "", 10, MUTED, wraplength=660)
    report.pack(fill="x")
    panel = tk.Frame(bus, bg=BG, padx=12, pady=9)

    names = card(parent, T("孔位與可用容量", "Ports and usable capacity"),
                 T("更改孔位名稱不會改變該孔的管路尺寸。", "Renaming a port preserves its tubing dimensions."))
    names.pack(fill="x")
    grid = row(names)
    for idx, p in enumerate(sorted(app.project["ports"], key=lambda item: item["id"])):
        line, col = idx % 4, (idx // 4) * 3
        label(grid, f"P{p['id']}", color=TEAL, bold=True).grid(row=line, column=col, padx=(0 if not col else 16, 7))
        name = entry(grid, p["name"], width=14)
        role = combo(grid, list(roles.values()), roles[p["role"]], width=11)
        name.grid(row=line, column=col+1, sticky="ew", padx=(0, 5), pady=3)
        role.grid(row=line, column=col+2, sticky="ew", pady=3)
        ports[p["id"]] = (name, role)
    for col in (1, 4):
        grid.columnconfigure(col, weight=1)
    bottom = apply_bar(names)
    label(bottom, T("可用容量", "Usable capacity")).pack(side="left")
    capacity = entry(bottom, config["usableCapacityUl"], width=8)
    capacity.pack(side="left", padx=8)
    label(bottom, "/ 250 µL", color=MUTED).pack(side="left")
    initial = signature()
    app.dirty(guard)
