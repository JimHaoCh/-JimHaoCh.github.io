"""Native protocol editor. All edits use snapshots and explicit commits."""
from copy import deepcopy
from datetime import date
from tkinter import messagebox, simpledialog
from tkinter.font import Font
from uuid import uuid4

from desktop import model
from desktop.tools import _num
from desktop.widgets import (tk, ttk, WHITE, INK, MUTED, TEAL, BLUE, LINE,
                             AMBER, FONT, card, label, row, button, combo, entry, fmt, clock)


FIELDS = {
    "infuse": ("sourcePort", "chipPort", "volumeUl", "transitionUl", "flowUlMin",
               "pulseVolumeUl", "aspirateFlowUlMin", "wastePort", "conditioningUl", "conditioningCycles"),
    "wash": ("washPort", "wastePort", "volumeUl", "cycles", "aspirateFlowUlMin", "flowUlMin"),
    "wait": ("label", "durationSec"), "checkpoint": ("label",)
}
PORT_ROLES = {"sourcePort": "reagent", "chipPort": "chip", "washPort": "wash", "wastePort": "waste"}
COLORS = {"infuse": TEAL, "wash": BLUE, "wait": "#62728c", "checkpoint": "#a56419"}


def time_label(seconds):
    """Keep a short wait visible even when it occupies less than one pixel."""
    if 0 < seconds < 1:
        return f"{seconds:.4g} s"
    whole, ms = divmod(round(seconds * 1000), 1000)
    return clock(whole) + (f".{ms:03}".rstrip("0") if ms else "")


def step_names(T):
    return {"infuse": T("注入", "Infuse"), "wash": T("清洗", "Wash"),
            "wait": T("等待", "Wait"), "checkpoint": T("人工確認", "Checkpoint")}


def fresh_experiment(operator=""):
    return {"id": f"EXP-{date.today():%Y%m%d}-{uuid4().hex[:8].upper()}",
            "chipId": "", "operator": operator, "notes": ""}


def change_step(project, index, operation, value=None):
    """Return an independent draft and the row to focus after the change."""
    draft = deepcopy(project)
    steps = draft["steps"]
    if operation == "insert":
        index += 1
        steps.insert(index, deepcopy(value))
    elif not 0 <= index < len(steps):
        raise IndexError(index)
    elif operation == "edit":
        steps[index] = deepcopy(value)
    elif operation == "duplicate":
        steps.insert(index + 1, dict(deepcopy(steps[index]), id=uuid4().hex))
        index += 1
    elif operation == "delete":
        steps.pop(index)
        index = min(index, len(steps) - 1)
    elif operation == "move" and 0 <= value < len(steps):
        steps.insert(value, steps.pop(index))
        index = value
    else:
        raise ValueError(operation)
    return draft, index


def template_steps(steps):
    """Only persist editable step fields. Never transfer hardware or confirmations."""
    return [{k: deepcopy(s[k]) for k in ("id", "type", *FIELDS[s["type"]]) if k in s} for s in steps]


def example(project, kind, T, source_index=0):
    # Keep example parameters in sync with the original v0.2.1 planner.
    if kind in ("infuse", "wash"):
        step = next(s for s in model.default_project()["steps"] if s["type"] == kind)
        for key, role in PORT_ROLES.items():
            if key in step:
                ids = [p["id"] for p in project["ports"] if p["role"] == role]
                i = source_index if key == "sourcePort" else 0
                step[key] = ids[i] if i < len(ids) else None
    elif kind == "wait":
        step = {"type": kind, "durationSec": 60, "label": T("反應等待", "Reaction wait")}
    else:
        step = {"type": kind, "label": T("核對流路", "Verify the fluid path")}
    return dict(step, id=uuid4().hex)


def describe(step, T):
    """Return route, quantity and delivery rate columns."""
    kind = step["type"]
    if kind == "infuse":
        route = f"P{step['sourcePort']} → P{step['chipPort']}"
        volume = fmt(step["volumeUl"]) + T("  ＋ 置換 ", "  + offset ") + fmt(step["transitionUl"])
    elif kind == "wash":
        route = f"P{step['washPort']} → P{step['wastePort']}"
        volume = f"{fmt(step['volumeUl'])}  ×  {step['cycles']}"
    else:
        return step["label"], "—", "—"
    pulsed = kind == "infuse" and step["flowUlMin"] < 60
    return route, volume, fmt(step["flowUlMin"]) + (T("  脈衝", "  pulse") if pulsed else "")


def popup(app, title):
    dialog = tk.Toplevel(app.root, bg=WHITE, padx=20, pady=14)
    dialog.title(title)
    dialog.transient(app.root)
    dialog.resizable(False, False)
    dialog.bind("<Escape>", lambda e: dialog.destroy())
    label(dialog, title, 13, INK, True).pack(anchor="w", pady=(0, 8))
    return dialog


def show(dialog, app):
    dialog.update_idletasks()
    x = app.root.winfo_rootx() + (app.root.winfo_width() - dialog.winfo_reqwidth()) // 2
    y = app.root.winfo_rooty() + (app.root.winfo_height() - dialog.winfo_reqheight()) // 2
    if x >= 0 and y >= 0:
        dialog.geometry(f"+{x}+{y}")
    dialog.grab_set()


class Editor:
    def __init__(self, app, parent):
        self.app, self.T, self.project = app, app.T, app.project
        T, project = self.T, self.project
        self.steps = project["steps"]
        self.names = step_names(T)
        self.index = next((i for i, step in enumerate(self.steps)
                           if step["id"] == getattr(app, "selected_step_id", None)), 0 if self.steps else -1)
        self.drag, self.moving = None, False
        self.spans = []
        self.durations = {s["id"]: 0 for s in self.steps}
        plan = None
        if self.steps:
            try:
                plan = model.plan(project)
                for action in plan["actions"]:
                    self.durations[action["stepId"]] += action["durationSec"]
            except ValueError as exc:
                label(parent, str(exc), color=AMBER, wraplength=820).pack(anchor="w")

        head = card(parent)
        head.pack(fill="x", pady=(0, 10))
        bar = row(head, pady=0)
        button(bar, T("實機前核對", "Hardware review"), lambda: app.start(app.project),
               state="normal" if plan else "disabled").pack(side="right")
        button(bar, T("模擬流程", "Simulate"), lambda: app.simulate(app.project), "primary",
               state="normal" if plan else "disabled").pack(side="right", padx=7)
        exp = project.get("experiment", {})
        button(bar, T("實驗資料", "Experiment"), self.metadata).pack(side="right")
        label(bar, project["name"], 13, INK, True, wraplength=330).pack(side="left", fill="x", expand=True)
        chip = exp.get("chipId")
        revision = row(head, pady=(0, 2))
        current = app.simulated(project)
        label(revision, T("此版本已完成模擬", "Simulation completed for this draft") if current else
              T("此版本尚未完成模擬", "Current draft not yet simulated"),
              9, TEAL if current else AMBER, True).pack(side="right")
        label(revision, exp.get("id") or T("尚無實驗編號", "No experiment ID") if not chip else
              f"{exp['id']}   /   {chip}", 9, MUTED, wraplength=450).pack(side="left")
        if plan:
            totals = row(head, pady=(10, 2))
            for name, amount in ((T("預估時間", "Duration"), time_label(plan["totalSeconds"])),
                                 (T("新液", "Target"), fmt(plan["totalDoseUl"]) + " µL"),
                                 (T("置換", "Displacement"), fmt(plan["totalTransitionUl"]) + " µL"),
                                 (T("直接排廢", "Direct waste"), fmt(plan["totalWasteUl"]) + " µL")):
                cell = tk.Frame(totals, bg=WHITE)
                cell.pack(side="left", expand=True, fill="x")
                label(cell, name, 9, MUTED).pack(side="left")
                label(cell, amount, 11, TEAL, True).pack(side="left", padx=5)
            self.small = Font(root=head, family=FONT, size=9)
            self.bold = Font(root=head, family=FONT, size=9, weight="bold")
            self.track_y = self.small.metrics("linespace") + 11
            self.track_end = self.track_y + max(32, self.bold.metrics("linespace") + 10)
            self.line_height = self.small.metrics("linespace") + 8
            self.width, self.hover, self.offset = 0, None, 0
            self.short, self.chips = [], []
            self.canvas = tk.Canvas(head, bg=WHITE, height=85, width=1, highlightthickness=0)
            self.canvas.pack(fill="x")
            self.canvas.bind("<Configure>", self.draw)
            self.canvas.bind("<ButtonPress-1>", self.press)
            self.canvas.bind("<ButtonRelease-1>", self.release)
            self.canvas.bind("<Motion>", self.point)
            self.canvas.bind("<Leave>", lambda e: self.preview(None))
            self.canvas.bind("<Escape>", self.cancel)
            self.canvas.bind("<FocusOut>", self.cancel)
            self.canvas.bind("<Alt-Left>", lambda e: self.move(self.index - 1))
            self.canvas.bind("<Alt-Right>", lambda e: self.move(self.index + 1))
            label(head, T("移到片段上可預覽，拖曳可排序。估時不含切閥、通訊、到位與人工確認時間。",
                          "Hover to preview or drag to reorder. Timing excludes switching, communication, position checks and manual holds."),
                  9, MUTED, wraplength=700).pack(anchor="w")
        else:
            self.canvas = None

        box = card(parent)
        box.pack(fill="x")
        add = row(box, pady=(0, 8))
        label(add, T("插入步驟", "Insert"), 10, INK, True).pack(side="left", padx=(0, 10))
        button(add, T("流程範本", "Templates"), self.templates).pack(side="right")
        for kind, title in self.names.items():
            button(add, "＋ " + title, lambda k=kind: self.edit(k)).pack(side="left", padx=(0, 5))

        table = row(box, pady=0)
        cols = [("#", 42), (T("動作", "Action"), 104), (T("路徑／說明", "Route / note"), 174),
                (T("體積 (µL)", "Volume (µL)"), 152), (T("流率 (µL/min)", "Rate (µL/min)"), 118),
                (T("時間", "Duration"), 88)]
        tree = self.tree = ttk.Treeview(table, columns=[str(i) for i in range(len(cols))],
                                        show="headings", selectmode="browse", height=min(9, max(4, len(self.steps))))
        scroll = ttk.Scrollbar(table, orient="vertical", command=tree.yview)
        tree.configure(yscrollcommand=scroll.set)
        scroll.pack(side="right", fill="y")
        tree.pack(fill="both", expand=True)
        for i, (title, width) in enumerate(cols):
            tree.heading(str(i), text=title, anchor="w")
            tree.column(str(i), width=width, minwidth=35, stretch=i != 0)
        for i, step in enumerate(self.steps):
            kind = step["type"]
            duration = self.durations[step["id"]]
            time = T("待確認", "Manual") if kind == "checkpoint" else time_label(duration) if plan else "—"
            tree.insert("", "end", iid=f"s{i}", values=(f"{i+1:02}", self.names[kind], *describe(step, T), time))
        tree.bind("<<TreeviewSelect>>", self.select)
        tree.bind("<Double-Button-1>", lambda e: self.edit() if tree.identify_row(e.y) else None)
        tree.bind("<Return>", lambda e: self.edit())
        tree.bind("<ButtonPress-1>", self.press)
        tree.bind("<ButtonRelease-1>", self.release)
        tree.bind("<Alt-Up>", lambda e: self.move(self.index - 1))
        tree.bind("<Alt-Down>", lambda e: self.move(self.index + 1))
        menu = row(box, pady=(10, 3))
        self.tools = []
        for title, command, kind in (
                (T("編輯", "Edit"), self.edit, "primary"),
                (T("上移", "Move up"), lambda: self.move(self.index - 1), "normal"),
                (T("下移", "Move down"), lambda: self.move(self.index + 1), "normal"),
                (T("複製", "Duplicate"), lambda: self.modify("duplicate"), "normal"),
                (T("刪除", "Delete"), self.remove, "danger")):
            tool = button(menu, title, command, kind)
            tool.pack(side="left", padx=(0, 6))
            self.tools.append(tool)
        self.details = label(box, "", 10, MUTED, wraplength=800)
        self.details.pack(fill="x", pady=(3, 0))
        if self.index >= 0:
            self.focus(self.index)
        self.select()

    def draw(self, event=None):
        c = self.canvas
        if c is None:
            return
        w = c.winfo_width()
        if w < 100 or self.width == w:
            return
        self.width, self.drag, self.hover = w, None, None
        c.delete("all")
        self.spans.clear()
        self.times, self.short = [], []
        top, bottom = self.track_y, self.track_end
        total = sum(self.durations.values())
        if total:
            for i in range(5):
                x = min(max(1, w*i/4), w-1)
                caption = time_label(total*i/4) if total < 4 else clock(total*i/4)
                c.create_text(x, 2, text=caption, font=self.small, fill=MUTED,
                              anchor="nw" if i == 0 else "ne" if i == 4 else "n",
                              tags="timeline-ruler")
                c.create_line(x, top-7, x, top-1, fill=MUTED)
        else:
            c.create_text(0, 2, text=self.T("等待人工確認，不計時", "Manual checkpoints · no timed steps"),
                          font=self.small, fill=MUTED, anchor="nw")
        elapsed = 0
        for i, step in enumerate(self.steps):
            d = self.durations[step["id"]]
            self.times.append(elapsed)
            x = w*elapsed/total if total else w*i/len(self.steps)
            elapsed += d
            end = w*elapsed/total if total else w*(i+1)/len(self.steps)
            self.spans.append((x, end))
            kind = step["type"]
            if d == 0 or end-x < 40:
                self.short.append(i)
            if total and d == 0:
                continue
            c.create_rectangle(x, top, max(x+1, end-1), bottom, fill=COLORS[kind],
                               outline="", tags="timeline-segment")
            if end-x >= 25:
                title = f"{i+1:02}   {self.names[kind]}"
                route = describe(step, self.T)[0] if kind in ("infuse", "wash") else ""
                detail = f"{title}    {route}    {time_label(d)}" if d else title
                for text in (detail, title, str(i+1)):
                    if self.bold.measure(text) + 10 < end-x:
                        c.create_text((x+end)/2, (top+bottom)/2, text=text, font=self.bold, fill=WHITE)
                        break
        for i in self.short:
            if self.steps[i]["type"] == "checkpoint":
                x = min(max(self.spans[i][0], 7), w-7)
                c.create_polygon(x, top-7, x+7, top, x, top+7, x-7, top,
                                 fill=COLORS["checkpoint"], outline=WHITE, tags="timeline-gate")
        self.preview_y = bottom+7
        self.chip_y = self.preview_y+self.line_height
        height = self.chip_y + (self.line_height + 4 if self.short else 0)
        c.configure(height=height)
        self.mark_selection()

    def mark_selection(self):
        """Keep the proportional track unchanged on selection or mouse motion."""
        if not self.spans:
            return
        c = self.canvas
        c.delete("selection")
        x, end = self.spans[self.index]
        x = min(x, self.width-4)
        c.create_line(x, self.track_end+4, max(x+4, end-1), self.track_end+4,
                      fill=INK, width=3, tags="selection")
        if self.short:
            self.shortcuts()
        self.preview(self.hover, force=True)

    def shortcuts(self, shift=0):
        """Bound compact buttons to a single row, including consecutive checkpoints."""
        c = self.canvas
        c.delete("shortcuts")
        self.chips.clear()
        gap = self.bold.measure("000   " + self.names["checkpoint"]) + 26
        page = max(1, (self.width-78)//gap)
        if shift:
            self.offset += shift*page
        elif self.index in self.short:
            self.offset = self.short.index(self.index)//page*page
        self.offset = max(0, min(self.offset, (len(self.short)-1)//page*page))
        visible = self.short[self.offset:self.offset+page]
        y, h = self.chip_y, self.line_height
        for j, i in enumerate(visible):
            x = j*gap
            kind = self.steps[i]["type"]
            color = COLORS[kind]
            self.chips.append((x, x+gap-6, i))
            c.create_rectangle(x+1, y+1, x+gap-6, y+h-1, outline=color,
                               fill=color if i == self.index else WHITE, tags=("shortcuts", "timeline-short"))
            c.create_text(x+gap/2-3, y+h/2, text=f"{i+1:02}   {self.names[kind]}", font=self.bold,
                          fill=WHITE if i == self.index else color, tags="shortcuts")
        for direction, x, enabled, icon in ((-1, self.width-72, self.offset>0, "‹"),
                                             (1, self.width-36, self.offset+page<len(self.short), "›")):
            if enabled:
                self.chips.append((x, x+34, direction-2))
                c.create_rectangle(x, y, x+34, y+h, fill="#edf3fa", outline="", tags="shortcuts")
                c.create_text(x+17, y+h/2, text=icon, fill=BLUE, font=self.bold, tags="shortcuts")

    def preview(self, i, force=False):
        c = self.canvas
        if not self.spans or (i == self.hover and not force):
            return
        self.hover = i
        c.configure(cursor="hand2" if i is not None else "")
        c.delete("timeline-preview")
        c.delete("timeline-drop")
        dragging = self.drag is not None and self.moving
        if dragging:
            if i is None or i < 0 or i == self.drag:
                caption = self.T("放開以保留原順序", "Release to keep the current order")
            else:
                boundary = self.spans[i][int(i > self.drag)]
                x = min(max(boundary, 2), self.width-2)
                c.create_line(x, self.track_y-6, x, self.track_end+6, fill="#f9ae35",
                              width=4, tags="timeline-drop")
                caption = self.T(f"將步驟 {self.drag+1} 移到第 {i+1} 位",
                                 f"Move step {self.drag+1} to position {i+1}")
        else:
            i = self.index if i is None or i < 0 else i
            step = self.steps[i]
            start, d = self.times[i], self.durations[step["id"]]
            route = " ".join(describe(step, self.T)[0].split())
            route = route if len(route) <= 16 else route[:15] + "…"
            span = self.T("等待人工確認", "Until confirmed") if not d else (
                f"– {time_label(start+d)}    ({time_label(d)})")
            caption = f"{i+1:02}   {self.names[step['type']]}    {route}    ·    {time_label(start)}  {span}"
        c.create_text(1, self.preview_y+2, text=caption, font=self.small, fill=INK,
                      anchor="nw", tags="timeline-preview")

    def hit(self, event):
        if event.widget is self.tree:
            item = self.tree.identify_row(event.y)
            return int(item[1:]) if item else None
        if not self.spans or not 0 <= event.x < self.width:
            return None
        if self.chip_y <= event.y < self.chip_y+self.line_height:
            return next((i for x, end, i in self.chips if x <= event.x <= end), None)
        if abs(event.y-self.track_y) <= 8:
            for i in self.short:
                if self.steps[i]["type"] == "checkpoint" and abs(event.x-self.spans[i][0]) <= 8:
                    return i
        if self.track_y <= event.y <= self.track_end:
            return next((i for i, (x, end) in enumerate(self.spans) if x <= event.x < end), None)

    def cancel(self, event=None):
        if self.drag is not None and self.drag_widget is self.canvas:
            self.drag = None
            self.preview(None, force=True)

    def point(self, event):
        if self.drag is not None and not self.moving and abs(event.x-self.origin) >= 6:
            self.moving = True
            self.preview(self.hit(event), force=True)
        else:
            self.preview(self.hit(event))

    def press(self, event):
        if self.app.busy():
            return
        self.drag_widget = event.widget
        self.drag, self.moving, self.origin = self.hit(event), False, event.x
        if self.drag is not None and event.widget is self.canvas:
            if self.drag < 0:
                shift, self.drag = self.drag+2, None
                self.shortcuts(shift)
                self.preview(None, force=True)
                return
            self.canvas.focus_set()
            self.focus(self.drag)

    def release(self, event):
        source, self.drag = self.drag, None
        if source is None:
            return
        dest = self.hit(event)
        if event.widget is self.canvas:
            self.preview(dest, force=True)
            if not self.moving and abs(event.x-self.origin) < 6:
                return
        if dest is not None and dest >= 0 and source != dest and not self.app.busy():
            self.index = source
            self.move(dest)
            return "break"

    def focus(self, index):
        key = f"s{index}"
        self.tree.selection_set(key)
        self.tree.focus(key)
        self.tree.see(key)

    def select(self, event=None):
        selection = self.tree.selection()
        if selection:
            self.index = int(selection[0][1:])
        i = self.index
        for tool, allowed in zip(self.tools, (i >= 0, i > 0, 0 <= i < len(self.steps) - 1, i >= 0, i >= 0)):
            tool.config(state="normal" if allowed else "disabled")
        T = self.T
        if i < 0:
            self.details.config(text=T("請新增步驟或選用範本。", "Add a step or choose a template."))
            return
        step = self.steps[i]
        self.app.selected_step_id = step["id"]
        names = {p["id"]: p["name"] for p in self.project["ports"]}
        port = lambda n: f"P{n} · {names.get(n, '—')}"
        text, color = step.get("label", ""), MUTED
        if step["type"] == "infuse":
            text = f"{port(step['sourcePort'])}  →  {port(step['chipPort'])}"
            total = step["volumeUl"] + step["transitionUl"]
            text += T("    單次行程 ", "    Stroke ") + fmt(total) + " µL"
            if step["conditioningCycles"]:
                text += T("    預洗 ", "    Condition ") + f"{fmt(step['conditioningUl'])} µL × {step['conditioningCycles']} → P{step['wastePort']}"
            if step["flowUlMin"] < 60:
                color = AMBER
                text += T("\n低於 60 µL/min，採脈衝排液，瞬時流量可能不穩。",
                          "\nBelow 60 µL/min delivery is pulsed and may be unstable.")
        elif step["type"] == "wash":
            text = f"{port(step['washPort'])}  →  {port(step['wastePort'])}"
            text += T("    不經晶片入口管。", "    Bypasses the chip inlet.")
        self.details.configure(text=text, foreground=color)
        self.mark_selection()

    def apply(self, draft, index, dialog=None):
        if self.app.busy() or self.app.project is not self.project:
            return
        try:
            model.validate(draft, allow_empty=True)
        except ValueError as exc:
            messagebox.showerror(self.T("核對流程", "Review protocol"), str(exc), parent=dialog or self.app.root)
            return
        if dialog:
            dialog.destroy()
        self.app.selected_step_id = draft["steps"][index]["id"] if draft["steps"] else None
        self.app.commit(draft)

    def modify(self, operation, value=None, dialog=None):
        project, index = change_step(self.project, self.index, operation, value)
        self.apply(project, index, dialog)

    def move(self, dest):
        if 0 <= dest < len(self.steps) and self.index != dest:
            self.modify("move", dest)
        return "break"

    def remove(self):
        if messagebox.askyesno(self.T("刪除步驟", "Delete step"),
                                self.T("確定刪除所選步驟？", "Delete the selected step?"), parent=self.app.root):
            self.modify("delete")

    def edit(self, kind=None):
        if self.app.busy() or (kind is None and self.index < 0):
            return
        T = self.T
        step = example(self.project, kind, T) if kind else deepcopy(self.steps[self.index])
        typ = step["type"]
        title = T("新增", "Add") if kind else T("編輯", "Edit")
        win = popup(self.app, f"{title}  ·  {self.names[typ]}")
        fields, choices = {}, {}
        captions = {
            "sourcePort": T("來源孔", "Source"),
            "chipPort": T("晶片入口", "Chip inlet"),
            "washPort": T("清洗液孔", "Wash port"),
            "wastePort": T("廢液孔", "Waste port"),
            "volumeUl": T("晶片新液量 (µL)", "Chip target (µL)") if typ == "infuse" else T("每次清洗量 (µL)", "Wash per cycle (µL)"),
            "transitionUl": T("前段置換量 (µL)", "Displacement (µL)"),
            "flowUlMin": T("排液流率 (µL/min)", "Delivery (µL/min)"),
            "pulseVolumeUl": T("每次脈衝量 (µL)", "Pulse (µL)"),
            "aspirateFlowUlMin": T("吸液流率 (µL/min)", "Aspiration (µL/min)"),
            "conditioningUl": T("每次預洗量 (µL)", "Conditioning (µL)"),
            "conditioningCycles": T("預洗次數", "Conditioning cycles"),
            "cycles": T("清洗次數", "Wash cycles"),
            "durationSec": T("等待時間 (s)", "Duration (s)"),
            "label": T("步驟說明", "Instruction")
        }
        grid = row(win)
        for index, key in enumerate(FIELDS[typ]):
            r, col = divmod(index, 2) if typ in ("wash", "infuse") else (index, 0)
            label(grid, captions[key], 9, MUTED).grid(row=2*r, column=col, sticky="w", padx=5)
            if key in PORT_ROLES:
                ports = [p for p in self.project["ports"] if p["role"] == PORT_ROLES[key]]
                choices[key] = {f"P{p['id']} · {p['name']}": p["id"] for p in ports}
                value = next((k for k, n in choices[key].items() if n == step.get(key)), "")
                control = combo(grid, list(choices[key]), value, width=23)
            else:
                control = entry(grid, step.get(key, 1), width=23 if typ in ("wash", "infuse") else 45)
            fields[key] = control
            control.grid(row=2*r + 1, column=col, sticky="ew", padx=5, pady=(0, 6))
        note = {
            "infuse": T("新液量與置換量合計須在單次行程內。低於 60 µL/min 採脈衝輸送。預洗量與次數同為零時略過預洗。",
                        "Target and displacement must fit one fill. Below 60 µL/min delivery is pulsed. Set both conditioning fields to zero to skip."),
            "wash": T("清洗液排向廢液孔，無法清除晶片入口管內殘液。", "Wash drains to waste and bypasses the chip inlet."),
            "checkpoint": T("需由操作者確認後才會繼續。", "Requires operator confirmation to continue."),
            "wait": T("預估時間包含此段等待。", "Included in the duration estimate.")
        }
        label(win, note[typ], 9, AMBER if typ == "infuse" else MUTED, wraplength=435).pack(anchor="w", pady=4)

        def save():
            edited = deepcopy(step)
            for key, field in fields.items():
                text = field.get().strip()
                if key in choices:
                    edited[key] = choices[key].get(text)
                elif key == "label":
                    edited[key] = text
                else:
                    try:
                        edited[key] = _num(field)
                    except ValueError:
                        messagebox.showerror(captions[key], T("請輸入有效數值。", "Enter a finite number."), parent=win)
                        field.focus_set()
                        return
            self.modify("insert" if kind else "edit", edited, win)

        actions = row(win)
        button(actions, T("套用", "Apply"), save, "primary").pack(side="right")
        button(actions, T("取消", "Cancel"), win.destroy).pack(side="right", padx=8)
        show(win, self.app)

    def metadata(self):
        if self.app.busy():
            return
        T = self.T
        win = popup(self.app, T("實驗資料", "Experiment"))
        exp = self.project.get("experiment") or fresh_experiment()
        fields = {}
        for key, name in (("name", T("流程名稱", "Protocol")), ("id", T("實驗編號", "Experiment ID")),
                          ("chipId", T("晶片編號", "Chip ID")), ("operator", T("操作者", "Operator"))):
            line = row(win)
            label(line, name, 10, MUTED, width=14).pack(side="left")
            fields[key] = entry(line, self.project["name"] if key == "name" else exp[key], width=34)
            fields[key].pack(side="right", expand=True, fill="x")
        label(win, T("備註", "Notes"), 10, MUTED).pack(anchor="w")
        notes = tk.Text(win, height=4, width=51, font=(FONT, 10), wrap="word",
                        relief="flat", highlightbackground=LINE, highlightthickness=1)
        notes.insert("1.0", exp["notes"])
        notes.pack(fill="x")

        def save(new=False):
            draft = deepcopy(self.project)
            values = {k: field.get().strip() for k, field in fields.items()}
            draft["name"] = values.pop("name")
            if new:
                if not messagebox.askyesno(T("新實驗", "New experiment"),
                        T("保留流程與操作者。產生新編號並清除晶片編號、備註與備液紀錄？",
                          "Keep the workflow and operator, create an ID and clear chip ID, notes and inventory?"), parent=win):
                    return
                draft["experiment"] = fresh_experiment(values["operator"])
                draft.pop("inventory", None)
            else:
                draft["experiment"] = dict(values, notes=notes.get("1.0", "end-1c"))
            self.apply(draft, self.index, win)

        actions = row(win)
        button(actions, T("新實驗", "New experiment"), lambda: save(True)).pack(side="left")
        button(actions, T("套用", "Apply"), save, "primary").pack(side="right")
        button(actions, T("取消", "Cancel"), win.destroy).pack(side="right", padx=6)
        show(win, self.app)

    def templates(self):
        if self.app.busy():
            return
        app, T = self.app, self.T
        win = popup(app, T("流程範本", "Timeline templates"))
        a, wash, b = example(self.project, "infuse", T), example(self.project, "wash", T), example(self.project, "infuse", T, 1)
        presets = [
            (T("單次注入", "One infusion"), [a]),
            (T("兩種試劑與等待", "Two reagents with a wait"), [a, example(self.project, "wait", T), b]),
            (T("清洗至廢液", "Wash to waste"), [wash]),
            (T("換液與人工確認", "Switch with manual check"), [a, example(self.project, "checkpoint", T), wash, b])
        ]
        custom = list(app.data.get("templates", []))
        pick = combo(win, [], width=54)
        pick.pack(fill="x")
        preview = tk.Listbox(win, width=64, height=7, relief="flat", bg="#f3f6fa",
                             font=(FONT, 10), fg=INK, borderwidth=0, activestyle="none")
        preview.pack(fill="x", pady=8)
        note = label(win, T("套用前請核對孔位。替換步驟會保留原本的設備及管路設定。",
                            "Check port assignments. Replacing steps retains hardware and tubing settings."),
                     9, MUTED, wraplength=500)
        note.pack(anchor="w")

        def selected():
            i = pick.current()
            return template_steps(presets[i][1] if i < len(presets) else custom[i-len(presets)]["steps"])

        def display(event=None):
            preview.delete(0, "end")
            delete.configure(state="normal" if pick.current() >= len(presets) else "disabled")
            try:
                steps = selected()
                model.validate(dict(self.project, steps=steps))
            except (KeyError, TypeError, ValueError):
                preview.insert("end", T("請檢查範本、孔位與幫浦容量是否相符。", "Check the template, port roles and capacity."))
                apply.configure(state="disabled")
                return
            for i, step in enumerate(steps):
                route, vol, rate = describe(step, T)
                detail = f"{vol} µL   ·   {rate} µL/min" if vol != "—" else ""
                if step["type"] == "wait":
                    detail = fmt(step["durationSec"]) + " s"
                preview.insert("end", f"  {i+1:02}   {self.names[step['type']]}   {route}   {detail}")
            apply.configure(state="normal")

        def fill(i):
            pick.configure(values=[n for n, _ in presets] + [T("自訂", "Saved") + " · " + r["name"] for r in custom])
            pick.current(i)
            display()

        def store(index):
            previous = app.data.get("templates")
            app.data["templates"] = custom.copy()
            saved = False
            try:
                saved = app.persist()
            finally:
                if not saved:
                    custom[:] = previous or []
                    if previous is None:
                        app.data.pop("templates", None)
                    else:
                        app.data["templates"] = previous
            if saved:
                fill(index)

        def save():
            name = simpledialog.askstring(T("儲存範本", "Save template"), T("範本名稱", "Template name"), parent=win)
            if name is None:
                return
            name = name.strip()
            if not 1 <= len(name) <= 64 or any(s["name"] == name for s in custom):
                messagebox.showerror(T("範本", "Templates"), T("請輸入不重複的名稱（1–64 字）。",
                                     "Enter a unique name (1–64 characters)."), parent=win)
                return
            try:
                model.validate(self.project)
                custom.append(dict(id="tpl-" + uuid4().hex, name=name, steps=template_steps(self.steps)))
            except ValueError as exc:
                messagebox.showerror(T("範本", "Templates"), str(exc), parent=win)
                return
            store(len(presets) + len(custom) - 1)

        def remove():
            offset = pick.current() - len(presets)
            if offset >= 0 and messagebox.askyesno(T("刪除範本", "Delete template"),
                    T("確定刪除此範本？此操作無法復原。", "Delete this template permanently?"), parent=win):
                custom.pop(offset)
                store(0)

        def replace():
            if messagebox.askyesno(T("替換流程", "Replace timeline"),
                                    T("以預覽的步驟取代目前流程？", "Replace the current timeline with these steps?"), parent=win):
                draft = deepcopy(self.project)
                draft["steps"] = [dict(s, id=uuid4().hex) for s in selected()]
                self.apply(draft, 0, win)

        actions = row(win, pady=(10, 2))
        button(actions, T("儲存目前流程", "Save current"), save).pack(side="left")
        delete = button(actions, T("刪除範本", "Delete"), remove, "danger")
        delete.pack(side="left", padx=5)
        apply = button(actions, T("替換流程", "Replace steps"), replace, "primary")
        apply.pack(side="right")
        button(actions, T("關閉", "Close"), win.destroy).pack(side="right", padx=5)
        pick.bind("<<ComboboxSelected>>", display)
        fill(0)
        show(win, app)


def build(app, parent):
    return Editor(app, parent)
