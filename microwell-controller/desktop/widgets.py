"""Standard desktop controls and shared spacing."""
import math
import sys
import tkinter as tk
from tkinter import ttk

BG, WHITE, INK, MUTED = "#f3f6fa", "#ffffff", "#17324d", "#52687c"
TEAL, BLUE, RED, LINE, PALE, AMBER = "#087e75", "#205fab", "#ac3646", "#d9e2ed", "#e6f4f2", "#925714"
FONT = "Microsoft JhengHei UI" if sys.platform == "win32" else "Noto Sans CJK TC"


def theme(root):
    style = ttk.Style(root)
    style.theme_use("clam")
    root.option_add("*Font", (FONT, 10))
    root.option_add("*tearOff", False)
    root.option_add("*Listbox.background", WHITE)
    root.option_add("*Listbox.foreground", INK)
    root.option_add("*Listbox.selectBackground", TEAL)
    style.configure(".", background=WHITE, foreground=INK, font=(FONT, 10), bordercolor=LINE)
    for kind, base, txt, border, hover in (
        ("TButton", WHITE, INK, LINE, "#e8f0f7"),
        ("Primary.TButton", TEAL, WHITE, TEAL, "#07635f"),
        ("Danger.TButton", RED, WHITE, RED, "#8c2334"),
        ("Flat.TButton", WHITE, TEAL, WHITE, PALE),
    ):
        style.configure(kind, padding=(10, 6), anchor="center", relief="flat",
                        background=base, foreground=txt, bordercolor=border,
                        lightcolor=base, darkcolor=base, focusthickness=1)
        style.map(kind, background=[("disabled", "#e6edf3"), ("active", hover)],
                  foreground=[("disabled", "#758697")],
                  bordercolor=[("disabled", LINE), ("focus", BLUE), ("active", BLUE)])
    for name in ("TEntry", "TCombobox"):
        style.configure(name, padding=5, fieldbackground=WHITE, bordercolor="#b9cbdc", arrowsize=14)
        style.map(name, bordercolor=[("focus", BLUE)], fieldbackground=[("readonly", WHITE)],
                  selectbackground=[("readonly", WHITE)], selectforeground=[("readonly", INK)])
    style.configure("TNotebook", background=BG, borderwidth=0)
    style.configure("TNotebook.Tab", padding=(12, 7))
    style.map("TNotebook.Tab", background=[("selected", PALE)], foreground=[("selected", TEAL)])
    style.configure("Treeview", rowheight=max(31, int(root.winfo_fpixels("1i") / 3.1)),
                    background=WHITE, fieldbackground=WHITE)
    style.configure("Treeview.Heading", background=BG, font=(FONT, 10, "bold"), padding=(5, 6))
    style.map("Treeview", foreground=[("selected", "#075b56")], background=[("selected", "#d3efea")])
    style.configure("Horizontal.TProgressbar", troughcolor=BG, background=TEAL, bordercolor=LINE)
    style.configure("Vertical.TScrollbar", arrowsize=12, troughcolor=BG, background="#dae3ed")


def label(parent, text, size=10, color=INK, bold=False, **kw):
    opts = dict(bg=parent.cget("bg"), fg=color, anchor="w", justify="left",
                font=(FONT, size, "bold" if bold else "normal"), borderwidth=0)
    opts.update(kw)
    return tk.Label(parent, text=text, **opts)


def card(parent, title="", subtitle=""):
    inner = tk.Frame(parent, bg=WHITE, highlightbackground=LINE, highlightthickness=1, padx=15, pady=12)
    if title:
        label(inner, title, 12, bold=True).pack(fill="x", pady=(0, 4))
    if subtitle:
        hint = label(inner, subtitle, 9, MUTED, wraplength=790)
        hint.pack(fill="x", pady=(0, 6))
        hint.bind("<Configure>", lambda e: hint.configure(wraplength=min(740, max(140, e.width - 4))))
    return inner


def row(parent, **kw):
    item = tk.Frame(parent, bg=parent.cget("bg"))
    item.pack(**dict(dict(fill="x", pady=4), **kw))
    return item


def button(parent, text, command, kind="normal", **kw):
    kw.setdefault("width", -8)
    kw.setdefault("style", {"normal":"TButton", "flat":"Flat.TButton", "primary":"Primary.TButton",
                            "danger":"Danger.TButton"}[kind])
    return ttk.Button(parent, text=text, command=command, **kw)


def entry(parent, value="", width=12, **kw):
    box = ttk.Entry(parent, width=width, **kw)
    if value is not None and value != "":
        box.insert(0, str(value))
    return box


def combo(parent, values, value=None, width=18, editable=False, **kw):
    kw.setdefault("state", "normal" if editable else "readonly")
    box = ttk.Combobox(parent, values=values, width=width, **kw)
    if value is not None:
        box.set(str(value))
    elif values:
        box.current(0)
    return box


def fmt(x):
    if x is None:
        return "—"
    if isinstance(x, (int,float)) and math.isfinite(x):
        return f"{x:.3f}".rstrip("0").rstrip(".")
    return str(x)


def clock(seconds):
    if seconds is None:
        return "—"
    hours, remainder = divmod(max(0, int(seconds)), 3600)
    return f"{hours:02}:{remainder // 60:02}:{remainder % 60:02}"
