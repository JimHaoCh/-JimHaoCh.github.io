"""Layout checks for disposable --smoke sessions. No system DPI changes or device calls."""
from tkinter import ttk
from tkinter.font import Font

from desktop.uitest import _PAGES, _widgets, _example
from desktop.widgets import FONT, theme


def _inside(control, parent):
    """Is the entire widget in the indicated viewport, including both edges?"""
    if not control.winfo_viewable():
        return False
    for pos, size in (("winfo_rootx", "winfo_width"), ("winfo_rooty", "winfo_height")):
        start = getattr(control, pos)() - getattr(parent, pos)()
        length = getattr(control, size)()
        if start < 0 or length <= 1 or start + length > getattr(parent, size)():
            return False
    return True


def _stop(app):
    btn = app.stop_btn
    return bool(_inside(btn, app.root) and btn.instate(("!disabled",)) and btn.cget("command")
                and btn.winfo_width() >= btn.winfo_reqwidth()
                and btn.winfo_height() >= btn.winfo_reqheight())


def _page(app, page):
    """Measure the real scroll region and bring a named page control into view."""
    root, c, inner = app.root, app.canvas, app.inner
    root.update()
    viewport = [c.winfo_width(), c.winfo_height()]
    content = [inner.winfo_width(), inner.winfo_height()]
    label = app.T(*_PAGES[page])
    target = next((w for w in _widgets(inner)
                   if isinstance(w, ttk.Button) and w.cget("text") == label), None)
    bars = {str(w.cget("orient")) for w in c.master.winfo_children()
            if isinstance(w, ttk.Scrollbar) and w.winfo_viewable()}
    # Vertical scrolling snaps to 16-pixel increments. Check the last controls
    # separately from a potentially unreachable sliver of bottom padding.
    c.xview_moveto(1)
    c.yview_moveto(1)
    root.update_idletasks()
    gap = [max(0, round(length - origin - span))
           for length, origin, span in zip(content, (c.canvasx(0), c.canvasy(0)), viewport)]
    edges = all(length <= span or (axis in bars and missing <= tolerance)
                for length, span, axis, missing, tolerance in zip(
                    content, viewport, ("horizontal", "vertical"), gap, (1, 16)))
    reachable = False
    if target is not None:
        for move, pos, size, length, span in zip(
                (c.xview_moveto, c.yview_moveto), ("winfo_rootx", "winfo_rooty"),
                ("winfo_width", "winfo_height"), content, viewport):
            center = getattr(target, pos)() - getattr(inner, pos)() + getattr(target, size)()/2
            move(max(0, (center - span/2)/length))
        root.update_idletasks()
        reachable = _inside(target, c)
    c.xview_moveto(0)
    c.yview_moveto(0)
    root.update_idletasks()
    return dict(viewport=viewport, content=content, edge_gap_px=gap, scroll_edges=edges,
                control=label, control_reachable=reachable, stop=_stop(app))


def _rebuild(app, lang, page):
    app.lang, app.active = lang, page
    app.shell()
    theme(app.root)
    app.refresh()
    app.root.update()


def run(app, capture):
    """Exercise scaling on the isolated desktop; this is not a Windows DPI test."""
    root = app.root
    saved = root.tk.call("tk", "scaling"), app.lang, app.active, app.sim_speed
    if app.busy() or app.status.get("recoveryRequired"):
        raise AssertionError("Scaling checks require an idle, disposable profile")
    report = dict(method="Tk scaling simulation at 96 DPI baseline", native_dpi_test=False,
                  cases=[], warnings=[])
    try:
        for percent in (125, 150, 200):
            root.tk.call("tk", "scaling", 96 * percent / 7200)
            for lang in ("zh", "en"):
                # Keep a single draft identity per case. _example creates fresh step IDs.
                # Otherwise a previous, different stopped result correctly hides Simulate.
                if not app.commit(_example(lang)):
                    raise AssertionError("Cannot prepare the disposable scaling draft")
                _rebuild(app, lang, "protocol")
                key = f"{percent}-{lang}"
                pages = {}
                case = dict(percent=percent, language=lang, tk_dpi=round(root.winfo_fpixels("1i"), 1),
                            line_height=Font(root=root, family=FONT, size=10).metrics("linespace"),
                            window=[root.winfo_width(), root.winfo_height()], pages=pages)
                report["cases"].append(case)
                hidden = [k for k, item in app.nav.items()
                          if not _inside(item, root) or item.winfo_height() < item.winfo_reqheight()]
                case["nav_clipped"] = hidden
                if hidden:
                    report["warnings"].append(f"{key} navigation: {', '.join(hidden)}")
                for page in _PAGES:
                    app.go(page)
                    if app.active != page:
                        raise AssertionError(f"{key} could not navigate to {page}")
                    result = pages[page] = _page(app, page)
                    if not result["stop"]:
                        raise AssertionError(f"{key} inaccessible STOP on {page}")
                    if not result["control_reachable"] or not result["scroll_edges"]:
                        report["warnings"].append(f"{key} check scrolling on {page}")
                # Invoke STOP solely on a live, offline simulation. Never invoke
                # the standalone controller button in its idle operating mode.
                app.sim_speed = 1
                app.simulate(app.project)
                root.update()
                if not _stop(app) or not app.sim or app.live().get("mode") != "simulation":
                    raise AssertionError(f"{key} simulation STOP is missing or inaccessible")
                if capture:
                    capture("scale-" + key)
                if not app.sim or app.hardware_live or app.live().get("mode") != "simulation":
                    raise AssertionError(f"{key} no active simulation to stop")
                app.stop_btn.invoke()
                root.update()
                if app.busy() or app.sim:
                    raise AssertionError(f"{key} simulation STOP did not work")
                case["simulation_stop"] = True
    finally:
        old, lang, page, app.sim_speed = saved
        root.tk.call("tk", "scaling", old)
        if not app.busy():
            _rebuild(app, lang, page)
    report["status"] = "review" if report["warnings"] else "passed"
    return report
