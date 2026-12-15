"""Migration, browser parity and offline-only checks for the native planner."""
from copy import deepcopy
import json
from pathlib import Path
import shutil
import subprocess
import unittest

from desktop import model


def isolated_prime(p):
    return dict(p, steps=[dict(id="prime-1", type="prime", sourcePort=2, wastePort=8,
                               volumeUl=603, strokeUl=250, flowUlMin=120)])


class DesktopModelTests(unittest.TestCase):
    def setUp(self):
        self.p = model.default_project("en")

    def test_default_protocol_snapshot(self):
        compiled = model.plan(self.p)
        self.p["ports"][1]["name"] = "新名稱"
        self.assertEqual(compiled["actions"][0]["label"], "Select P2 · Reagent 1")
        self.assertEqual(len(compiled["actions"]), 12)
        self.assertEqual(compiled["totalSeconds"], 1660)
        self.assertEqual(compiled["totalDoseUl"], 200)
        self.assertEqual(compiled["totalTransitionUl"], 40)
        self.assertEqual(compiled["totalWasteUl"], 100)
        self.assertEqual(compiled["perPortConsumption"], {1: 0, 2: 120, 3: 120, 4: 0, 5: 0, 6: 0, 7: 100, 8: 0})

    def test_draft_not_run(self):
        self.p["steps"] = []
        raw = model.serialize(self.p, allow_empty=True)
        self.assertEqual(model.parse(raw, allow_empty=True), self.p)
        with self.assertRaises(ValueError):
            model.parse(raw)
        with self.assertRaises(ValueError):
            model.plan(self.p)

    def test_json_roundtrip_versions(self):
        self.assertEqual(model.parse(model.serialize(self.p)), self.p)
        t = model.default_tubing()
        self.p["hardware"]["tubing"] = t
        self.assertEqual(json.loads(model.serialize(self.p))["version"], 1)
        t.update(portsCm={"1": 15, "2": 10}, commonCm=5,
                 portsDiameterMm={"1": .3, "2": .8}, commonDiameterMm=.5)
        raw = model.serialize(self.p)
        self.assertEqual(json.loads(raw)["version"], 2)
        self.assertEqual(model.parse(raw), self.p)
        v = model.tubing_volumes(t, 2, 1)
        self.assertAlmostEqual(v["total"], 70.68583470577)
        self.assertAlmostEqual(v["intake"] + v["delivery"] - v["common"], v["total"])
        self.assertIsNone(model.tubing_volumes(t, 3, 1)["total"])
        t["portsCm"]["3"] = 0
        self.assertEqual(model.tubing_volumes(t, 3, 1)["source"], 0)

    def test_invalid_import(self):
        for raw in ["{", '{"a":1,"a":3}', "null", "1" * (2 * 1024 * 1024 + 1),
                    json.dumps(dict(self.p, version=2)), json.dumps(dict(self.p, version=True)),
                    json.dumps(dict(self.p, x=float("inf"))), json.dumps(dict(self.p, prototype=None))]:
            with self.subTest(value=raw[:12]), self.assertRaises(ValueError):
                model.parse(raw)
        t = model.default_tubing()
        self.p["hardware"]["tubing"] = t
        for val in (True, 0, -1, float("inf"), 1e-300, 1e300):
            t["commonDiameterMm"] = val
            with self.assertRaises(ValueError):
                model.serialize(self.p)

    def test_simulation_precision_and_capacity(self):
        first = self.p["steps"][0]
        first.update(volumeUl=230.1, transitionUl=19.9)
        p = model.plan(self.p)
        self.assertIn("HARDWARE_VOLUME_RESOLUTION", [w["code"] for w in p["warnings"]])
        self.assertEqual(p["actions"][3]["formalVolumeUl"], 230.1)
        for changes in [dict(volumeUl=231), dict(flowUlMin=0), dict(chipPort=8),
                        dict(aspirateFlowUlMin=1e-318), dict(conditioningCycles=1),
                        dict(pulseVolumeUl=True)]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                model.plan(dict(self.p, steps=[dict(first, **changes)]))

    def test_usb_pairing_must_match_configuration(self):
        h = self.p["hardware"]
        h["pump"]["port"], h["valve"]["port"] = "COM5", "COM6"
        pair = {k: dict(h[k], vid=1027, pid=24577, serial_number=k, location=None,
                        hardware_id="USB VID:PID=0403:6001") for k in ("pump", "valve")}
        h["usbPairing"] = pair
        self.assertEqual(model.parse(model.serialize(self.p)), self.p)
        for invalid in [None, "USB", {}, dict(pair, pump="COM1"),
                        dict(pair, valve=dict(pair["valve"], port="COM5"))]:
            h["usbPairing"] = invalid
            with self.assertRaises(ValueError):
                model.parse(json.dumps(self.p))

    def test_isolated_prime(self):
        p = isolated_prime(self.p)
        with self.assertRaises(ValueError):
            model.parse(json.dumps(p))
        job = model.plan(p)
        self.assertEqual(job["strokes"], [250, 250, 103])
        self.assertEqual(job["totalWasteUl"], 603)
        self.assertEqual(job["totalSeconds"], 603)
        self.assertEqual(job["volumeBasis"], "nominal-piston")
        self.assertEqual([a["portId"] for a in job["actions"]], [2, 2, 8, 8] * 3)
        p["steps"][0]["wastePort"] = 1
        with self.assertRaises(ValueError):
            model.plan(p)

    def test_checkpoint_and_pulse(self):
        s = self.p["steps"][0]
        s.update(volumeUl=1.5, transitionUl=1, pulseVolumeUl=1, flowUlMin=10)
        self.p["steps"].append(dict(id="gate", type="checkpoint", label="核對"))
        a = model.plan(self.p)["actions"]
        self.assertFalse(model.delivery_at(a[-1], 1e5)["complete"])
        self.assertEqual(model.delivery_at(a[3], 5)["formalDeliveredUl"], 0)
        for sec in [12.5, 14.99]:
            delivered = model.delivery_at(a[3], sec)
            self.assertFalse(delivered["complete"])
            self.assertEqual(delivered["formalDeliveredUl"], 1.5)
            self.assertFalse(delivered["on"])
        self.assertTrue(model.delivery_at(a[3], 15)["complete"])

    def test_calibration_and_inventory(self):
        r = dict(id="a", stepId=self.p["steps"][0]["id"], key="route", at="2026-01-01T00:00:00.000Z",
                 experimentId="A", chipId="", sourcePort=2, chipPort=1, flowUlMin=10, notes="測試")
        self.p["calibration"] = dict(dead=[dict(r, firstUl=1, stableUl=2)],
                                     flow=[dict(r, id="b", seconds=60, volumeUl=10, massMg=10, density=1)])
        self.p["inventory"] = {"2": dict(role="reagent", name="Reagent 1", availableUl=0, reserveUl=0)}
        self.assertEqual(model.parse(model.serialize(self.p)), self.p)
        self.p["calibration"]["flow"][0]["seconds"] = 0
        with self.assertRaises(ValueError):
            model.validate(self.p)

    @unittest.skipUnless(shutil.which("node") and (Path(__file__).resolve().parents[1]/"web/core.js").is_file(),
                         "Original planner parity requires source checkout and Node")
    def test_compare_with_original_javascript_model(self):
        conditioned = deepcopy(self.p)
        conditioned["steps"][0].update(conditioningUl=12, conditioningCycles=2, pulseVolumeUl=7)
        conditioned["steps"][-1].update(flowUlMin=120)
        conditioned["steps"].extend([dict(type="wait", durationSec=17, label="Wait", id="w"),
                                     dict(type="checkpoint", label="Check", id="c")])
        cases = [self.p, conditioned, isolated_prime(self.p)]
        script = """
        const core = require('./web/core.js');
        const cases = JSON.parse(require('fs').readFileSync(0, 'utf8'));
        const runs = cases.map(p => {
          const plan = p.steps[0].type === 'prime' ? core.compilePrime(p,p.steps[0]) : core.compile(p);
          plan.warnings = plan.warnings.map(w => w.code);
          plan.states = plan.actions.map(a => [0, 1, 5, a.durationSec].map(s => core.deliveryAt(a, s)));
          return plan;
        });
        process.stdout.write(JSON.stringify(runs));
        """
        reference = subprocess.run(["node", "-e", script], cwd=Path(__file__).resolve().parents[1],
                                   input=json.dumps(cases).encode(), capture_output=True, check=True, timeout=15)
        for p, expected in zip(cases, json.loads(reference.stdout)):
            actual = model.plan(p)
            actual["warnings"] = [w["code"] for w in actual["warnings"]]
            actual["states"] = [[model.delivery_at(a, t) for t in (0, 1, 5, a["durationSec"])]
                                for a in actual["actions"]]
            self.assertEqual(json.loads(json.dumps(actual)), expected)
