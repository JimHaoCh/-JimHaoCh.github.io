"""Native desktop shell. Tk owns all UI transitions, including confirmed starts."""
import hashlib
import json
from queue import Queue, Empty
from time import monotonic
from threading import Thread
from tkinter import filedialog, messagebox
from copy import deepcopy
from pathlib import Path

import executor
import hardware
from desktop import (VERSION, editor, history, devices, model, tools, tubing, dashboard,
                     monitor, storage, migration)
from desktop.simulator import Simulation
from desktop.errors import message as error_message
from desktop.widgets import (tk, ttk, BG, WHITE, INK, MUTED, LINE, TEAL, BLUE, PALE,
                             RED, FONT, theme, label, button, clock)

PAGES = {
    "home": ("實驗總覽", "Overview", dashboard.build),
    "protocol": ("流程編輯", "Protocol", editor.build),
    "tubing": ("管路設定", "Tubing", tubing.build),
    "tools": ("流路工具", "Flow tools", tools.build),
    "run": ("執行監看", "Monitor", monitor.build),
    "history": ("實驗歷史", "History", history.build),
    "setup": ("設備設定", "Devices", devices.build),
    "acceptance": ("實機驗收", "Device tests", tools.acceptance),
}


class Application:
    def __init__(self, root, state, runner):
        self.root, self.runner = root, runner
        self.path = state / "Desktop" / "workspace.json"
        self.project, self.data, recovered = storage.load_workspace(self.path)
        self._dismissed_run = None
        self.lang = self.data.get("lang", "zh")
        self.wiring = self.data.get("wiring", "isolated")
        self.selected_step_id = None
        self.status = runner.snapshot()
        self.sim, self.sim_speed, self.last_sim = None, 1, None
        self.io_queue, self.pending = Queue(), False
        self.reviewing, self.hardware_live = False, False
        self.guard = self.callback = None
        self.undo_stack, self.redo_stack = [], []
        self.active = "setup" if self.status.get("recoveryRequired") else (
            "home" if self.data.get("home") else "protocol")
        self.root.title("Microwell Flow Desktop   ·   " + VERSION)
        self.root.configure(bg=BG)
        self.root.minsize(850, 570)
        self.root.geometry(f"{min(1360,root.winfo_screenwidth()-24)}x{min(850,root.winfo_screenheight()-95)}")
        theme(root)
        self.root.protocol("WM_DELETE_WINDOW", self.close)
        self.root.bind_all("<MouseWheel>", self.wheel, add="+")
        for key, action in (("o", self.open), ("s", self.export), ("z", self.undo), ("y", self.redo)):
            root.bind("<Control-" + key + ">", lambda e, fn=action: self.shortcut(e, fn))
        root.bind("<F12>", lambda e: self.stop() if self.hardware_live or self.sim else None)
        self.shell()
        self.refresh()
        if recovered:
            messagebox.showwarning("Microwell Flow Desktop", self.T(
                "已從上一份有效備份還原工作區。請重新核對流程、管路與設備設定。",
                "Restored the last valid workspace backup. Recheck the protocol, tubing and devices."),
                parent=root)
        self.last = monotonic()
        root.after(100, self.poll)

    def shortcut(self, event, fn):
        if event.widget.winfo_toplevel() == self.root and self.root.grab_current() is None:
            fn()
            return "break"

    def T(self, zh, en):
        return zh if self.lang == "zh" else en

    def notify(self, text, error=False):
        self.message.configure(text=str(text).replace("\n", "  "), fg=RED if error else MUTED)

    def error(self, text):
        text = error_message(self.lang, text)
        self.notify(text, True)
        messagebox.showerror("Microwell Flow", str(text), parent=self.root)

    def dirty(self, guard):
        self.guard = guard

    def on_tick(self, fn):
        self.callback = fn

    def shell(self):
        for old in self.root.winfo_children():
            old.destroy()
        T = self.T
        header = tk.Frame(self.root, bg=WHITE, padx=14, pady=8)
        header.pack(fill="x")
        label(header, "Microwell Flow", 15, INK, True).grid(row=0, column=0, sticky="w", padx=(0, 12))
        header.columnconfigure(1, weight=1)
        controls = tk.Frame(header, bg=WHITE)
        controls.grid(row=0, column=2, sticky="e")
        editbar = tk.Frame(header, bg=WHITE)
        editbar.grid(row=0, column=1, sticky="w")
        self.stop_btn = button(controls, T("幫浦停止", "Pump STOP"), self.stop, "danger")
        self.stop_btn.pack(side="right", padx=(12,0))
        button(controls, T("English", "繁體中文"),
               lambda: self.set_lang(T("en","zh"))).pack(side="right")
        self.indicator = label(controls, "", 10, TEAL, True)
        self.indicator.pack(side="right", padx=14)
        # Reserve space for STOP first, even with a narrow or scaled display.
        self.edits = {}
        for text, command in [(T("開啟", "Open"), self.open), (T("匯出", "Export"), self.export),
                              (T("復原", "Undo"), self.undo), (T("重做", "Redo"), self.redo)]:
            btn = button(editbar, text, command, "flat", width=6)
            btn.pack(side="left", padx=1)
            self.edits[command] = btn
        def arrange_header(_):
            required = sum(w.winfo_reqwidth() for w in header.winfo_children()) + 60
            second = header.winfo_width() < required
            if int(editbar.grid_info()["row"]) != int(second):
                editbar.grid_configure(row=int(second), column=0 if second else 1,
                                       columnspan=3 if second else 1, pady=(4, 0) if second else 0)
        header.bind("<Configure>", arrange_header)
        controls.bind("<Configure>", arrange_header)
        footer = tk.Frame(self.root, bg=WHITE, padx=15, pady=5)
        footer.pack(side="bottom", fill="x")
        label(footer, f"DESKTOP   /   {VERSION}", 9, MUTED).pack(side="right")
        self.message = label(footer, T("本機工作區　·　開啟程式不會自動操作設備。",
                                       "Local workspace   ·   Devices never start automatically."), 9, MUTED)
        self.message.pack(side="left", fill="x", expand=True)
        self.nav = {}
        rail = tk.Frame(self.root, bg="#142f48", padx=9, pady=15)
        rail.pack(side="left", fill="y")
        headings = {}
        for i, (key, (zh, en, _)) in enumerate(PAGES.items()):
            if i in (0, 4, 6):
                heading = {0:T("規劃","PLAN"), 4:T("執行","RUN"), 6:T("系統","SYSTEM")}[i]
                headings[key] = label(rail, heading, 9, "#9bb6ce", True)
                headings[key].pack(anchor="w", padx=11, pady=(12,6))
            item = tk.Button(rail, text=T(zh, en), width=11, anchor="w", padx=10, pady=7,
                             relief="flat", font=(FONT, 10, "bold"), borderwidth=0, cursor="hand2",
                             activebackground="#294a63", activeforeground=WHITE,
                             command=lambda page=key: self.go(page))
            item.pack(fill="x", pady=2)
            self.nav[key] = item
        def arrange_rail(event):
            # Keep all eight destinations reachable on compact, scaled screens.
            h = sum(w.winfo_reqheight()-2*w.winfo_pixels(w.cget("pady"))+4 for w in self.nav.values())
            gap = sum(w.winfo_reqheight()+18 for w in headings.values())
            show = event.height >= h+gap+70
            pad = max(1, min(7, (event.height-h-32-(gap if show else 0))//16))
            for key, head in headings.items():
                if show and not head.winfo_manager():
                    head.pack(before=self.nav[key], anchor="w", padx=11, pady=(12,6))
                elif not show and head.winfo_manager():
                    head.pack_forget()
            for item in self.nav.values():
                if item.winfo_pixels(item.cget("pady")) != pad:
                    item.configure(pady=pad)
        rail.bind("<Configure>", arrange_rail)
        area = tk.Frame(self.root, bg=BG)
        area.pack(fill="both", expand=True)
        self.canvas = tk.Canvas(area, bg=BG, highlightthickness=0, bd=0)
        vertical = ttk.Scrollbar(area, command=self.canvas.yview)
        horizontal = ttk.Scrollbar(area, orient="horizontal", command=self.canvas.xview)
        vertical.pack(side="right", fill="y")
        self.canvas.configure(yscrollcommand=vertical.set, xscrollcommand=horizontal.set, yscrollincrement=16)
        self.canvas.pack(fill="both", expand=True)
        self.inner = tk.Frame(self.canvas, bg=BG, padx=12, pady=12)
        self.window = self.canvas.create_window(0,0, anchor="nw", window=self.inner)
        def layout(_=None):
            w = self.canvas.winfo_width()
            width = max(w, 740, self.inner.winfo_reqwidth())
            if width > w and not horizontal.winfo_ismapped():
                horizontal.pack(side="bottom",fill="x",before=self.canvas)
            elif width <= w and horizontal.winfo_manager():
                horizontal.pack_forget()
            self.canvas.itemconfigure(self.window, width=width)
            self.canvas.configure(scrollregion=self.canvas.bbox("all"))
        self.canvas.bind("<Configure>", layout)
        self.inner.bind("<Configure>", layout)
        self.layout = layout

    def wheel(self, event):
        try:
            if event.widget.winfo_toplevel() != self.root or isinstance(
                    event.widget,(ttk.Combobox,ttk.Treeview,tk.Text,tk.Listbox)):
                return
            self.canvas.yview_scroll(-int(event.delta / 120) * 3, "units")
        except (tk.TclError, AttributeError):
            pass

    def refresh(self):
        self.callback = self.guard = None
        for w in self.inner.winfo_children():
            w.destroy()
        for key, btn in self.nav.items():
            active = key == self.active
            btn.configure(fg=WHITE if active else "#d6e3ed", bg=TEAL if active else "#142f48")
        self.canvas.yview_moveto(0)
        self.canvas.xview_moveto(0)
        self.page = PAGES[self.active][2](self, self.inner)
        self.layout()
        self.root.after_idle(self.layout_if_open)
        self.indicate()

    def layout_if_open(self):
        if self.canvas.winfo_exists():
            self.layout()

    def indicate(self):
        T = self.T
        if self.sim:
            txt, tone = T("模擬中","Simulation"), BLUE
        elif self.hardware_live:
            txt, tone = T("實機執行","Hardware run"), RED
        elif self.status.get("recoveryRequired"):
            txt, tone = T("待中斷核對","Recovery required"), RED
        elif self.pending:
            txt, tone = T("讀取中","Working"), BLUE
        else:
            txt, tone = T("待機","Idle"), TEAL
        self.indicator.configure(text=txt, fg=tone)
        for command, btn in self.edits.items():
            available = not self.busy() and not (
                (command == self.undo and not self.undo_stack) or
                (command == self.redo and not self.redo_stack))
            btn.configure(state="normal" if available else "disabled")
        self.stop_btn.configure(text=T("停止模擬","Stop simulation") if self.sim else
                                T("停止執行  F12","Stop run  F12") if self.hardware_live else
                                T("幫浦停止","Pump STOP"))

    def live(self):
        if self.sim:
            return self.sim.snapshot()
        if self.last_sim is not None:
            return self.last_sim
        if (self._dismissed_run and self._dismissed_run == self.status.get("runId")
                and self.status.get("state") not in executor.ACTIVE and not self.status.get("recoveryRequired")):
            return executor.Runner.idle_status()
        return self.status

    def _fingerprint(self, project):
        payload = json.dumps((VERSION, self.wiring, project), ensure_ascii=False, sort_keys=True,
                             allow_nan=False, separators=(",", ":"))
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()

    def simulated(self, project):
        return self.data.get("completedSimulation") == self._fingerprint(project)

    def _draft_changed(self):
        # Keep archived records and the controller recovery latch intact.
        self.last_sim = None
        self._dismissed_run = self.status.get("runId")
        self.return_prime = None
        self.refresh()

    def busy(self):
        return bool(self.sim or self.hardware_live or self.pending or self.reviewing)

    def allowed(self):
        if self.busy():
            self.notify(self.T("請先完成目前操作。", "Finish the active operation first."), True)
            return False
        return not self.guard or self.guard()

    def set_lang(self, lang):
        if lang == self.lang or not self.allowed():
            return
        self.data["lang"] = self.lang = lang
        self.persist()
        self.shell()
        self.refresh()

    def go(self, key):
        if self.allowed():
            if key == "tubing" and self.active == "protocol":
                tubing.follow_selection(self)
            self.active = key
            self.refresh()

    def persist(self):
        try:
            storage.save(self.path, self.project, self.data)
            return True
        except Exception as err:
            self.error(self.T("無法儲存本機草稿，請另行匯出。", "Cannot save the local draft. Export a copy.") + "\n" + str(err))
            return False

    def _save_revision(self, project, wiring):
        before = self.project, self.wiring
        self.project = project
        self.wiring = self.data["wiring"] = wiring
        if self.persist():
            return True
        self.project, self.wiring = before
        self.data["wiring"] = self.wiring
        return False

    def commit(self, project, *, reset=False, wiring=None):
        if self.busy():
            return False
        before = self.project, self.wiring
        if not self._save_revision(project, self.wiring if wiring is None else wiring):
            return False
        self.undo_stack = [] if reset else (self.undo_stack + [before])[-40:]
        self.redo_stack.clear()
        self._draft_changed()
        self.notify(self.T("已儲存本機草稿。","Draft saved locally."))
        return True

    def _restore(self, source, target):
        if source and self.allowed():
            prior, wiring = source[-1]
            changed = wiring != self.wiring or any(
                prior["hardware"].get(k) != self.project["hardware"].get(k)
                for k in ("pump","valve","usbPairing"))
            if changed and not messagebox.askyesno("Microwell Flow",
                    self.T("此操作將同時恢復接線模式與連線設定。執行前請重新核對設備。是否繼續？",
                           "Restore wiring and connections together? Verify the devices before starting."),
                    default="no", parent=self.root):
                return
            before = self.project, self.wiring
            if self._save_revision(prior, wiring):
                target.append(before)
                source.pop()
                self._draft_changed()

    def undo(self):
        self._restore(self.undo_stack, self.redo_stack)

    def redo(self):
        self._restore(self.redo_stack, self.undo_stack)

    def open(self):
        if not self.allowed():
            return
        path = filedialog.askopenfilename(parent=self.root, filetypes=[("JSON", "*.json")])
        if not path:
            return
        try:
            f = Path(path)
            if f.stat().st_size > 16 * 1024 * 1024:
                raise ValueError(self.T("檔案過大。","File too large."))
            text = f.read_text(encoding="utf-8-sig")
            raw = json.loads(text)
            if isinstance(raw, dict) and raw.get("format") != "microwell-workflow":
                if migration.import_extra(self,raw):
                    return
            p = model.parse(text)
            p.setdefault("experiment", editor.fresh_experiment())
            if messagebox.askyesno(self.T("開啟流程","Load workflow"),
                    f"{p['name']}\n\n" + self.T("取代目前草稿及連線設定？開始前請重新核對兩個 COM 埠。",
                    "Replace draft and connections? Recheck both COM ports before starting."), parent=self.root, default="no"):
                old_page, self.active = self.active, "protocol"
                if not self.commit(p):
                    self.active = old_page
        except Exception as err:
            self.error(err)

    def export(self):
        if not self.allowed():
            return
        try:
            text = model.serialize(self.project)
            path = filedialog.asksaveasfilename(parent=self.root, defaultextension=".json",
                                                filetypes=[("JSON","*.json")], initialfile="Microwell.json")
            if path:
                storage.save_file(storage.require_export_path(path, self.path.parent.parent), text)
                self.notify(self.T("已匯出流程。","Workflow exported."))
        except Exception as err:
            self.error(err)

    def io(self, work, done):
        """Only one read, pairing, recovery or standalone STOP in flight."""
        if self.busy():
            return
        self.pending = True
        self.indicate()
        def execute():
            try:
                value = work()
            except Exception as err:
                self.io_queue.put((None, err))
            else:
                self.io_queue.put((done, value))
        Thread(target=execute, name="desktop-io", daemon=True).start()

    def simulate(self, project):
        if not self.allowed():
            return
        try:
            self.sim = Simulation(project, self.lang)
        except (TypeError, ValueError, KeyError, OverflowError) as err:
            self.error(err)
            return
        self.active, self.last, self.last_sim = "run", monotonic(), None
        self.refresh()
        self.notify(self.T("僅模擬，不會送出設備指令。", "Simulation only. No device commands."))

    def pause(self):
        if self.sim:
            self.sim.pause()
            self.last = monotonic()

    def confirm_step(self):
        now = self.live()
        checkpoint = now.get("checkpoint")
        if not checkpoint or now.get("state") != "running":
            return
        try:
            (self.sim or self.runner).confirm(now["runId"], checkpoint["stepId"])
            self.last = monotonic()
            if not self.sim:
                self.status = self.runner.snapshot()
        except (executor.ExecutionError, ValueError) as err:
            self.error(err)

    def start(self, project):
        # No network or queued commands. Only this event loop can start a job.
        if not self.allowed():
            return
        self.status = self.runner.snapshot()
        if self.status.get("recoveryRequired"):
            self.go("setup")
            return
        candidate = deepcopy(project)
        self.reviewing = True
        try:
            plan = model.plan(candidate)
            executor.validate_connection(candidate.get("hardware"), self.wiring)
            ack = monitor.review(self, candidate, plan)
            if not ack:
                return
            self.status = self.runner.start(candidate, ack)
            self.last_sim = None
            self.hardware_live = True
        except Exception as exc:
            self.error(exc)
            return
        finally:
            self.reviewing = False
        self.active = "run"
        self.refresh()
        self.notify(self.T("實機模式　·　停止可按 F12。", "Hardware mode   ·   F12 to request a stop."))

    def stop(self):
        if self.sim:
            self.sim.stop()
            self._finish_sim()
            if self.callback:
                self.callback()
            return
        if self.hardware_live:
            # The runner alone owns motion cancellation and the STOP acknowledgement.
            self.status = self.runner.stop()
            if self.callback:
                self.callback()
            self.notify(self.T("已要求停止，請確認設備實際狀態。",
                               "Stop requested. Check the physical device status."), True)
            return
        if self.pending or self.reviewing:
            self.notify(self.T("通訊中，尚未送出停止指令。", "Communication busy. STOP was not sent."), True)
            return
        c = deepcopy(self.project["hardware"])
        try:
            params = devices.connection_guard(c, self.wiring, "pump", self.T)
        except (ValueError, KeyError) as err:
            self.error(err)
            return
        desc = self.T("向已套用的幫浦送出停止指令？請核對連接埠與站號。",
                      "Send STOP to the saved pump? Verify the port and address.")
        if not messagebox.askyesno("Microwell Flow", f"{desc}\n{params['port']}  ·  ID {params['address']}",
                                   parent=self.root, default="no"):
            return

        def received(result):
            ok = result.get("command_acknowledged") is True
            self.notify((self.T("幫浦已回覆 STOP，請人工確認設備已停止。",
                                "STOP acknowledged. Check the pump physically.") if ok else
                         self.T("未確認 STOP，請立即檢查設備。","STOP not confirmed. Check devices.")), True)
        self.io(lambda: hardware.stop_pump(**params, usb_pairing=c.get("usbPairing")), received)

    def _finish_sim(self):
        if not self.sim:
            return
        self.last_sim = self.sim.snapshot()
        self.sim = None
        snapshot = self.last_sim.get("projectSnapshot")
        if (self.last_sim["state"] == "completed" and snapshot == self.project
                and not self.last_sim.get("primeCount")):
            self.data["completedSimulation"] = self._fingerprint(snapshot)
        if history.add(self, self.last_sim):
            self.persist()
        self.indicate()

    def poll(self):
        try:
            if self.pending:
                try:
                    done, result = self.io_queue.get_nowait()
                except Empty:
                    return
                self.pending = False
                self.status = self.runner.snapshot()
                self.indicate()
                if done:
                    done(result)
                else:
                    self.error(result)
            if self.sim:
                now = monotonic()
                snap = self.sim.tick((now - self.last) * self.sim_speed)
                self.last = now
                if snap["state"] not in executor.ACTIVE:
                    self._finish_sim()
            if self.hardware_live:
                self.status = self.runner.snapshot()
                if self.status["state"] not in executor.ACTIVE:
                    self.hardware_live = False
                    if history.add(self, self.status):
                        self.persist()
                    self.indicate()
                    if self.status.get("recoveryRequired"):
                        self.notify(self.T("狀態未確認，請前往設備設定核對。",
                                           "Check the equipment and review the interruption in Devices."), True)
            if self.callback:
                self.callback()
        finally:
            if self.root.winfo_exists():
                self.root.after(200, self.poll)

    def close(self):
        if self.reviewing or self.pending:
            self.notify(self.T("請等目前操作完成再關閉。", "Wait for the current operation before closing."), True)
            return
        if self.hardware_live or self.runner.snapshot()["state"] in executor.ACTIVE:
            # Do not block the stop path on a confirmation dialog or close mid-motion.
            self.status = self.runner.stop()
            if self.callback:
                self.callback()
            self.notify(self.T("已要求停止。請核對停止結果與設備狀態，再關閉程式。",
                               "Stop requested. Check the result and devices before closing again."), True)
            return
        if self.sim:
            self.sim.stop()
            self._finish_sim()
        if self.guard and not self.guard():
            return
        if self.status.get("recoveryRequired") and not messagebox.askyesno("Microwell Flow",
                self.T("中斷尚未核對。請檢查實機。關閉後將保留鎖定。仍要關閉嗎？",
                       "Recovery still required. Check both devices. The lock will remain. Close?"),
                default="no", parent=self.root):
            return
        if not self.persist() and not messagebox.askyesno("Microwell Flow",
                self.T("草稿未儲存。仍要關閉嗎？", "Draft not saved. Close anyway?"), default="no"):
            return
        self.runner.shutdown()
        self.root.destroy()
