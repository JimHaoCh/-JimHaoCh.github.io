"""Review-only run history. Untrusted imports never configure or command a device."""
import csv
from datetime import datetime, timezone
import json
import re
from tkinter import filedialog

from desktop import storage
from desktop.widgets import tk, ttk, card, label, button, row, entry, combo, fmt, MUTED, TEAL, AMBER, FONT
from run_record import validate_run_id

_LIMIT = 30
_EVENTS = 1000
_FIELDS = ("id", "mode", "task", "status", "name", "at", "seconds", "steps", "formal",
           "displacement", "route", "primeTotal", "primeStroke", "primeRate", "discharged")
_HEADER = ("run_id", "mode", "task", "status", "protocol", "recorded_utc", "elapsed_s",
           "steps_planned", "new_reagent_estimate_uL", "displacement_estimate_uL", "prime_route",
           "prime_planned_uL", "prime_stroke_limit_uL", "prime_rate_uL_min", "prime_completed_strokes_uL",
           "events_kept", "events_truncated", "error", "experiment_id", "chip_id", "operator",
           "experiment_notes", "archive_state", "started_utc", "ended_utc")
_EVENT = ("at", "seconds", "kind", "stepId", "actionId", "actionType", "portId", "sourcePort",
          "volumeUl", "flowUlMin", "primeIndex", "primeCount", "primeDischargedUl", "pulseIndex",
          "commandedVolumeUl", "elapsedCycleSeconds", "latenessSeconds", "message", "label")
_EVENT_HEADER = ("event_utc", "event_elapsed_s", "event_kind", "step_id", "action_id", "action_type",
                 "port", "source_port", "action_uL", "flow_uL_min", "prime_index", "prime_count",
                 "prime_cumulative_strokes_uL", "pulse_index", "commanded_uL", "cycle_s",
                 "lateness_s", "message", "checkpoint_label")


def _time(value):
    try:
        return datetime.fromisoformat(str(value)).astimezone(timezone.utc)
    except (ValueError, OSError, OverflowError):
        return datetime(1970, 1, 1, tzinfo=timezone.utc)


def _summary(record):
    snap = record.get("projectSnapshot") or {}
    exp = record.get("experiment") or snap.get("experiment") or {}
    steps = snap.get("steps") or []
    prime = steps[0] if steps and steps[0].get("type") == "prime" else {}
    sim = record.get("mode") == "simulation"
    log = record.get("events") or []
    events = []
    for event in log[-_EVENTS:]:
        if not isinstance(event, dict):
            continue
        item = {k: event[k] for k in _EVENT if event.get(k) is not None}
        item.setdefault("message", "")
        item.setdefault("at", event.get("wallTime") or event.get("time") or "")
        item.setdefault("seconds", event.get("simulationSeconds", event.get("elapsedSeconds")))
        events.append(item)
    # Live hardware snapshots carry the end timestamp inside the terminal event.
    # The sealed archive also exposes the same summary at the top level.
    last = log[-1] if log and isinstance(log[-1], dict) else {}
    terminal = record.get("summary") or last.get("summary") or {}
    started = record.get("startedAt")
    ended = (record.get("endedAt") or record.get("completedAt") or record.get("interruptedAt")
             or terminal.get("endedAt"))
    # Keep the original display/sort time even after the archive becomes available.
    stamp = record.get("timestamp") or record.get("at") or (ended if sim else started) or started or ended
    return dict(id=record.get("runId") or record.get("id"), mode="simulation" if sim else "hardware",
                task="prime" if prime else record.get("task", "protocol"),
                status=record.get("state") or record.get("status", "unknown"),
                name=record.get("name") or snap.get("name", ""), at=stamp, startedAt=started, endedAt=ended,
                seconds=record.get("elapsedSeconds", record.get("seconds")), steps=len(steps),
                formal=None if prime else record.get("formalVolumeUl"),
                displacement=None if prime else record.get("displacedVolumeUl"),
                route=f"P{prime['sourcePort']} → P{prime['wastePort']}" if prime else "",
                primeTotal=prime.get("volumeUl"), primeStroke=prime.get("strokeUl"),
                primeRate=prime.get("flowUlMin"), discharged=record.get("primeDischargedUl"),
                archiveState=None if sim else record.get("archiveState", "unverified"),
                experiment={k: exp.get(k, "") for k in ("id", "chipId", "operator", "notes")},
                truncated=bool(record.get("eventsTruncated") or len(log) > _EVENTS),
                error=record.get("error") or "", events=events)


def add(app, record):
    """The caller persists the draft and the bounded summary together."""
    rec = _summary(record)
    if not rec["id"] or rec["status"] not in ("completed", "stopped", "interrupted", "fault"):
        return False
    saved = app.data.setdefault("history", [])
    if any((r["mode"], r["id"]) == (rec["mode"], rec["id"]) for r in saved):
        return False
    saved.insert(0, rec)
    del saved[_LIMIT:]
    if rec["mode"] == "simulation":
        # Keep the same event fields as the original v1 simulation export.
        events = []
        for event in rec["events"]:
            item = event.copy()
            item["wallTime"] = item.pop("at")
            item["simulationSeconds"] = item.pop("seconds")
            events.append(item)
        log = dict(record, status=rec["status"], id=rec["id"], events=events, error=rec["error"],
                   format="microwell-simulation-log", version=1, eventsTruncated=rec["truncated"])
        log["completedAt" if rec["status"] == "completed" else "interruptedAt"] = rec["at"]
        app.last_simulation_log = log
    return True


def _records(app):
    """Discover previous native archives even when there is no browser history."""
    index = {}
    for group in ("history", "legacyHistory"):
        for r in app.data.get(group, []):
            if isinstance(r, dict) and r.get("mode") in ("hardware", "simulation") and isinstance(r.get("id"), str):
                item = dict(r, origin=group)
                # A cached copy is not evidence that the archive still exists.
                if item["mode"] == "hardware":
                    item["archiveState"] = "unavailable"
                index.setdefault((r["mode"], r["id"]), item)
    store = getattr(app.runner, "record", None)
    if store:
        for path in store.runs.glob("*.snapshot.json"):
            key = ("hardware", path.name[:-len(".snapshot.json")])
            try:
                validate_run_id(key[1])
                if key not in index:
                    raw = json.loads(path.read_bytes())
                    if raw["runId"] != key[1] or not isinstance(raw.get("projectSnapshot"), dict):
                        raise ValueError("Run ID mismatch")
                    index[key] = dict(_summary(raw), origin="disk", status="unknown")
                index[key]["archiveState"] = "unverified"
            except (OSError, TypeError, KeyError, ValueError, RecursionError, AttributeError):
                index.setdefault(key, dict(id=key[1], mode="hardware", name="", status="unknown",
                                           origin="disk", archiveState="unavailable"))
    for item in index.values():
        if item.get("archiveState") == "unavailable" and item.get("status") == "completed":
            item["status"] = "unknown"
    return sorted(index.values(), key=lambda r: _time(r.get("at")), reverse=True)


def _verified(raw):
    """A recorded completion without a verified manifest cannot certify completion."""
    fields = raw.get("summary") or {}
    result = _summary({**fields, **raw, "mode": "hardware"})
    if raw["archiveState"] != "complete" and result["status"] == "completed":
        result["status"] = "unknown"
    return result


def _inspect(runner, run_id):
    """Return a UI-thread result even on failure, so old green labels are revoked."""
    try:
        raw = runner.archive(run_id)
        if raw.get("runId") != run_id or not isinstance(raw.get("projectSnapshot"), dict):
            raise ValueError("Invalid archive snapshot.")
        return _verified(raw), raw, None
    except Exception as error:
        return None, None, error


def _apply_check(record, checked):
    current, _, error = checked
    if error is not None:
        record["archiveState"] = "unavailable"
        if record.get("status") == "completed":
            record["status"] = "unknown"
        return
    recorded = record.get("at")
    record.update(current)
    if recorded:
        record["at"] = recorded


def _utc(value):
    if not value:
        return ""
    try:
        when = datetime.fromisoformat(value)
        return when.astimezone(timezone.utc).isoformat() if when.tzinfo is not None else ""
    except (ValueError, TypeError, OverflowError, OSError):
        return ""


def _cell(value):
    if isinstance(value, str) and re.match(r"^[\s\x00-\x1f\u200b]*[=+@＝＋－＠\t\r\n-]", value):
        return "'" + value
    return value


def _csv(stream, records, events=False):
    writer = csv.writer(stream, quoting=csv.QUOTE_ALL)
    writer.writerow(_HEADER + (_EVENT_HEADER if events else ()))
    for r in records:
        exp = r.get("experiment") or {}
        log = r.get("events") or []
        summary = [r.get(k) for k in _FIELDS] + [
            len(log), bool(r.get("truncated")), r.get("error"), exp.get("id"),
            exp.get("chipId"), exp.get("operator"), exp.get("notes"), r.get("archiveState"),
            _utc(r.get("startedAt")), _utc(r.get("endedAt"))]
        for event in (log or [{}]) if events else [{}]:
            detail = [event.get(k) for k in _EVENT] if events else []
            writer.writerow([_cell(v) for v in summary + detail])


def build(app, parent):
    T = app.T
    rows = _records(app)
    states = dict(completed=T("已完成", "Completed"), stopped=T("已停止", "Stopped"),
                  interrupted=T("已中斷", "Interrupted"), fault=T("異常", "Fault"),
                  unknown=T("待查", "Unknown"))
    archives = dict(complete=T("已核對封存檔", "Verified archive"),
                    incomplete=T("封存檔不完整", "Incomplete archive"),
                    unverified=T("封存檔待核對", "Unverified archive"),
                    unavailable=T("無封存檔", "No archive"))
    modes = [T("所有模式", "All modes"), T("模擬", "Simulation"), T("實機", "Hardware")]
    tasks = [T("所有作業", "All tasks"), T("流程", "Protocol"), T("排氣", "Priming")]
    top = card(parent, T("執行紀錄", "Run history"),
               T("保留最近 30 筆桌面摘要，每筆最多 1,000 個事件。實機封存檔另存於本機。",
                 "The latest 30 desktop summaries retain up to 1,000 events each. Device archives are stored separately."))
    top.pack(fill="x", pady=(0, 10))
    bar = row(top)
    label(bar, T("搜尋", "Search")).pack(side="left")
    query = entry(bar, width=22)
    query.pack(side="left", padx=8, fill="x", expand=True)
    mode = combo(bar, modes, modes[0], width=13)
    mode.pack(side="left", padx=4)
    task = combo(bar, tasks, tasks[0], width=13)
    task.pack(side="left", padx=4)
    frame = row(top)
    table = ttk.Treeview(frame, height=6, show="headings", selectmode="browse",
                         columns=("time", "mode", "task", "name", "experiment", "chip", "status"))
    for col, title, width in zip(table["columns"], (
            T("本機時間", "Local time"), T("模式", "Mode"), T("作業", "Task"),
            T("流程", "Protocol"), T("實驗編號", "Experiment"), T("晶片編號", "Chip"),
            T("結果", "Result")), (155, 90, 78, 140, 110, 105, 85)):
        table.heading(col, text=title)
        table.column(col, width=width, minwidth=52, anchor="w")
    scroll = ttk.Scrollbar(frame, command=table.yview)
    table.configure(yscrollcommand=scroll.set)
    scroll.pack(side="right", fill="y")
    table.pack(fill="x", expand=True)
    count = label(top, "", color=MUTED)
    count.pack(fill="x")
    detail = card(parent)
    detail.pack(fill="x")
    title = label(detail, "", bold=True, color=TEAL)
    title.pack(fill="x")
    facts = label(detail, "", wraplength=810)
    facts.pack(fill="x", pady=4)
    note = label(detail, "", color=AMBER, wraplength=810)
    note.pack(fill="x")
    actions = row(detail, pady=8)
    logs = row(detail)
    log = tk.Text(logs, height=7, font=(FONT, 10), relief="flat", bg="#f3f6fa", fg="#17324d",
                  width=40, padx=8, pady=6, wrap="word", state="disabled")
    scroll = ttk.Scrollbar(logs, command=log.yview)
    log.configure(yscrollcommand=scroll.set)
    scroll.pack(side="right", fill="y")
    log.pack(fill="x", expand=True)

    def save(kind, records, raw=None):
        if app.busy():
            return
        json_file = kind == "json"
        ext = ".json" if json_file else ".csv"
        suffix = "" if kind == "summary" else "-" + re.sub(r"[^a-zA-Z0-9_-]", "_", records[0]["id"])[:80]
        chosen = filedialog.asksaveasfilename(parent=app.root, defaultextension=ext,
                    initialfile="Microwell-" + kind + suffix + ext, filetypes=[(ext[1:].upper(), "*" + ext)])
        if not chosen:
            return

        def write():
            try:
                target = storage.require_export_path(chosen, app.path.parent.parent)
            except (OSError, ValueError):
                app.error(T("請另選程式資料夾以外的位置。", "Choose a location outside the application data folder."))
                return
            try:
                if json_file:
                    storage.save_file(target, json.dumps(raw, ensure_ascii=False, indent=2, allow_nan=False) + "\n")
                else:
                    with target.open("w", encoding="utf-8-sig", newline="") as f:
                        _csv(f, records, events=kind == "events")
                app.notify(T("已匯出 ", "Exported ") + target.name)
            except (OSError, ValueError, TypeError) as exc:
                app.error(str(exc))

        # Recheck records previously verified on this page. Do not trust a snapshot
        # that may have been deleted or modified while the file dialog was open.
        verified = [r for r in records if r.get("archiveState") == "complete"]
        if verified and (not json_file or raw.get("format") == "microwell-desktop-history"):
            def finish(checks):
                for r, check in zip(verified, checks):
                    _apply_check(r, check)
                render(preserve=True)
                write()

            def inspect_all():
                checks = []
                for r in verified:
                    current, _, error = _inspect(app.runner, r["id"])
                    checks.append((current, None, error))
                return checks

            app.io(inspect_all, finish)
        else:
            write()

    def show(_=None):
        for child in actions.winfo_children():
            child.destroy()
        log.configure(state="normal")
        log.delete("1.0", "end")
        sel = table.selection()
        if not sel:
            title.configure(text=T("尚未選取紀錄", "No run selected"))
            facts.configure(text="")
            note.configure(text="")
            log.configure(state="disabled")
            return
        r = rows[int(sel[0])]
        sim, exp = r["mode"] == "simulation", r.get("experiment") or {}
        origin = T("舊版摘要", "Legacy summary") if r.get("origin") == "legacyHistory" else ""
        title.configure(text="   ·   ".join(filter(None, (origin, r.get("name"), r["id"]))))
        volume = (T("排氣行程", "Priming strokes") + "  " + fmt(r.get("discharged")) + " µL"
                  if r.get("task") == "prime" else
                  T("新液估計", "Estimated dose") + "  " + fmt(r.get("formal")) + " µL     " +
                  T("置換估計", "Est. displacement") + "  " + fmt(r.get("displacement")) + " µL")
        facts.configure(text="   ·   ".join(filter(None, (exp.get("operator"), exp.get("notes"),
                            fmt(r.get("seconds")) + " s", volume, r.get("route")))))
        msg = T("模擬紀錄", "Simulation") if sim else archives.get(r.get("archiveState"), archives["unavailable"])
        note.configure(text="   ·   ".join(filter(None, (msg, r.get("error"),
            T("僅保留部分事件", "Partial event log") if r.get("truncated") else "",
            T("分享前請核對人員與設備資訊", "Review personal and device details before sharing")))))
        for event in r.get("events") or []:
            log.insert("end", f"{fmt(event.get('seconds'))} s    {event.get('message', '')}\n")
        log.see("end")
        log.configure(state="disabled")
        button(actions, T("事件 CSV", "Events CSV"), lambda: save("events", [r])).pack(side="left")
        recent = getattr(app, "last_simulation_log", None)
        full = sim and recent and recent.get("id") == r["id"] and recent.get("projectSnapshot")
        snapshot = recent if full else {"format": "microwell-desktop-history", "version": 1, "record": r}
        if r.get("at"):
            button(actions, T("模擬 JSON", "Simulation JSON") if full else T("摘要 JSON", "Summary JSON"),
                   lambda: save("json", [r], snapshot)).pack(side="left", padx=6)
        if sim:
            return

        def verify(export):
            def done(check):
                _apply_check(r, check)
                render(preserve=True)
                _, raw, error = check
                if error is not None:
                    app.error(error)
                elif export:
                    save("json", [r], raw)
            app.io(lambda: _inspect(app.runner, r["id"]), done)
        button(actions, T("核對封存", "Check archive"), lambda: verify(False)).pack(side="left", padx=4)
        button(actions, T("實機封存 JSON", "Device archive JSON"), lambda: verify(True), "primary").pack(side="left")

    def render(_=None, *, preserve=False):
        # A different row may be selected while the background check is running.
        # Refresh every column, including details and the current filter.
        selected = table.selection() if preserve else ()
        table.delete(*table.get_children())
        term = query.get().strip().casefold()
        for idx, r in enumerate(rows):
            exp = r.get("experiment") or {}
            m = 1 if r["mode"] == "simulation" else 2
            t = 2 if r.get("task") == "prime" else 1
            if mode.current() not in (0, m) or task.current() not in (0, t):
                continue
            stamp = _time(r["at"]).astimezone().strftime("%Y-%m-%d %H:%M:%S") if r.get("at") else "—"
            values = (stamp, modes[m], tasks[t], r.get("name", ""), exp.get("id", ""), exp.get("chipId", ""),
                      states.get(r.get("status"), states["unknown"]))
            if term in " ".join((*values, r["id"], exp.get("operator", ""))).casefold():
                table.insert("", "end", iid=str(idx), values=values)
        matches = table.get_children()
        count.configure(text=T("符合條件 ", "Matches ") + f"{len(matches)} / {len(rows)}")
        if matches:
            key = selected[0] if selected and selected[0] in matches else matches[0]
            table.selection_set(key)
            if preserve:
                table.see(key)
        show()

    export = button(bar, T("全部摘要 CSV", "All summaries CSV"), lambda: save("summary", rows))
    export.pack(side="left", padx=4)
    if not rows:
        export.state(["disabled"])
    table.bind("<<TreeviewSelect>>", show)
    query.bind("<KeyRelease>", render)
    mode.bind("<<ComboboxSelected>>", render)
    task.bind("<<ComboboxSelected>>", render)
    render()
