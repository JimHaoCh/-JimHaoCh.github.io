"""Offline route-selection and priming-form tests with no display or hardware."""
from copy import deepcopy
from types import SimpleNamespace
from unittest import TestCase, skipIf
from unittest.mock import Mock, patch

from desktop import model

try:
    import tkinter
except ImportError:
    tkinter = None
else:
    from desktop import tubing


@skipIf(tkinter is None, "Desktop requires tkinter")
class Tubing032Tests(TestCase):
    def setUp(self):
        self.project = model.default_project()
        self.app = SimpleNamespace(T=lambda zh, en: zh, project=self.project, tube_route=(2, 1),
                                   tube_view="prime", status={}, start=Mock(), simulate=Mock())
        self.ports = {p["id"]: p for p in self.project["ports"]}

    def test_entry_follows_infusion_or_wash_without_modifying_dimensions(self):
        self.project["hardware"]["tubing"] = dict(innerDiameterMm=0.8, portsCm={"2":10, "7":20},
                                                    commonCm=5, portsDiameterMm={"1":0.3})
        before = deepcopy(self.project)
        for step, route in zip(self.project["steps"], [(2, 1), (7, 8), (3, 1)]):
            self.app.selected_step_id = step["id"]
            tubing.follow_selection(self.app)
            self.assertEqual(self.app.tube_view, "route")
            self.assertEqual(self.app.tube_route, route)
        self.assertEqual(before, self.project)

    def test_no_route_preserves_manual_pair_and_tab(self):
        self.project["steps"].append(dict(id="wait", type="wait", label="Hold", durationSec=2))
        self.app.tube_view = "profiles"
        for step_id in ("wait", "missing", None):
            self.app.selected_step_id = step_id
            tubing.follow_selection(self.app)
            self.assertEqual((self.app.tube_view, self.app.tube_route), ("profiles", (2, 1)))

    def test_changed_outlet_and_manual_selection_inside_tubing_page(self):
        step = self.project["steps"][2]
        self.ports[6]["role"] = "chip"
        step["chipPort"] = 6
        self.app.selected_step_id = step["id"]
        tubing.follow_selection(self.app)
        self.assertEqual(self.app.tube_route, (3, 6))
        fields = [Mock(), Mock()]
        with patch.object(tubing, "combo", side_effect=fields), patch.object(tubing, "label"):
            tubing._route(self.app, self.ports, Mock(), Mock())
            fields[0].current.return_value = 0
            fields[0].bind.call_args.args[1](SimpleNamespace(widget=fields[0]))
        with patch.object(tubing, "combo"), patch.object(tubing, "label"):
            self.assertEqual(tubing._route(self.app, self.ports, Mock(), Mock()), (2, 6))
        tubing.follow_selection(self.app)
        self.assertEqual(self.app.tube_route, (3, 6))

    def test_manual_caption_uses_configured_inlets_in_both_languages(self):
        for ids, name in [([1],"P1"), ([6],"P6"), ([1,6],"P1 / P6"), ([],"")]:
            for i in (1, 6):
                self.ports[i]["role"] = "chip" if i in ids else "unused"
            self.assertEqual(tubing.chip_ports(self.project), name)
            for lang in (0, 1):
                canvas = Mock()
                canvas.winfo_width.return_value = 740
                canvas.bbox.return_value = (0, 0, 180, 20)
                tubing._prime_diagram(canvas, lambda *choices: choices[lang], self.ports[2], name)
                captions = {c.kwargs["tags"][0]:c.kwargs["text"] for c in canvas.create_text.call_args_list}
                self.assertIn("P8", captions["prime-waste"])
                if len(ids) == 1:
                    self.assertIn(name, captions["prime-manual"])
                else:
                    self.assertNotIn("P1", captions["prime-manual"])

    def test_previous_step_rejected_after_capacity_or_port_change(self):
        step = tubing._prime_job(self.project, 3, 260, 200, 120)["steps"][0]
        self.assertEqual(tubing._previous_prime(self.project, step)["sourcePort"], 3)
        for key, value in (("sourcePort", 1), ("flowUlMin", 65), ("wastePort", 4), ("volumeUl", 0)):
            self.assertIsNone(tubing._previous_prime(self.project, dict(step, **{key:value})))
        self.ports[3]["role"] = "unused"
        self.assertIsNone(tubing._previous_prime(self.project, step))
        self.ports[3]["role"] = "reagent"
        self.project["hardware"]["usableCapacityUl"] = 100
        self.assertIsNone(tubing._previous_prime(self.project, step))

    def test_return_from_review_prefills_once_without_start_or_edit(self):
        self.app.return_prime = tubing._prime_job(self.project, 3, 260, 200, 120)["steps"][0]
        before = deepcopy(self.project)
        def combo(parent, names, value, **kw):
            return Mock(current=Mock(return_value=names.index(value)), get=Mock(return_value=value))
        def variable(parent, value):
            return Mock(get=Mock(return_value=value))
        for expected in [("P3", "260", "200", "120"), ("P2", "", "250", "60")]:
            with patch.multiple(tubing, row=Mock(), label=Mock(), card=Mock(), button=Mock(),
                                tk=Mock(), ttk=Mock(), combo=Mock(side_effect=combo)):
                tubing.tk.StringVar.side_effect = variable
                tubing._prime(self.app, Mock(), self.ports, model.default_tubing())
                source, rate = (c.args[2] for c in tubing.combo.call_args_list)
                total, limit = (c.kwargs["value"] for c in tubing.tk.StringVar.call_args_list)
                self.assertEqual((source.split()[0], total, limit, rate), expected)
                self.assertIsNone(self.app.return_prime)
                self.app.start.assert_not_called()
                self.app.simulate.assert_not_called()
                self.assertEqual(self.project, before)
