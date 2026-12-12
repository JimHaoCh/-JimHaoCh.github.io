"""Integration checks use a fake serial service; no device is opened."""
from http.client import HTTPConnection
import json
from pathlib import Path
import tempfile
import threading
import unittest

import app
import executor
import hardware


class FakeHardware:
    def __init__(self):
        self.calls = []
        self.fail_stop = False

    def enumerate_ports(self):
        self.calls.append(("ports",))
        return [{"port": "COM4", "description": "fake adapter"}]

    def pair_adapters(self, pump, valve, ports):
        self.calls.append(("pair", ports))
        return {"pump": dict(pump, port=ports[1]), "valve": dict(valve, port=ports[0])}

    def read_snapshot(self, port, address, device, baudrate):
        self.calls.append(("read", port, address, device, baudrate))
        return {"device": device, "hardware_execution_ready": False, "values": {"reported_address": address}}

    def stop_pump(self, port, address, baudrate):
        self.calls.append(("stop", port, address, baudrate))
        if self.fail_stop:
            raise hardware.HardwareError("ACK lost", command_may_have_executed=True)
        return {"command_acknowledged": True, "physical_stop_confirmed": False}


class FakeRunner:
    def __init__(self):
        self.calls = []
        self.status = {"state": "idle", "events": [], "physicalStopConfirmed": False}

    def snapshot(self):
        return dict(self.status)

    def recover(self, config, wiring, confirmed):
        self.calls.append(("recover", config, wiring, confirmed))
        self.status.update(state="idle", recoveryRequired=False)
        return self.snapshot()

    def start(self, project, acknowledgements):
        candidate = executor.validate_project(project, acknowledgements)
        if self.status["state"] in executor.ACTIVE:
            raise executor.ExecutionError("already running")
        self.calls.append(("run", candidate))
        self.status = {"state": "preflight", "runId": "test-run", "projectSnapshot": candidate,
                       "events": [], "physicalStopConfirmed": False}
        return self.snapshot()

    def stop(self):
        self.calls.append(("cancel",))
        if self.status["state"] in executor.ACTIVE:
            self.status["state"] = "stopping"
        return self.snapshot()

    def shutdown(self, timeout):
        self.calls.append(("shutdown", timeout))


class ServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.directory = tempfile.TemporaryDirectory()
        Path(cls.directory.name, "index.html").write_text("<h1>editor</h1>")
        for name in ("archive.js", "flowmap.js", "templates.js", "prime.js", "calibration.js", "inventory.js", "liquids.js", "unlisted.js"):
            Path(cls.directory.name, name).write_text("// " + name)
        cls.fake = FakeHardware()
        cls.runner = FakeRunner()
        cls.server = app.LocalServer(0, cls.directory.name, cls.fake, runner=cls.runner)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(2)
        cls.directory.cleanup()

    def setUp(self):
        self.fake.calls.clear()
        self.fake.fail_stop = False
        self.runner.calls.clear()
        self.runner.status = {"state": "idle", "events": [], "physicalStopConfirmed": False}

    def run_payload(self):
        project = json.loads((Path(__file__).resolve().parents[1] / "examples/three_step_example.json").read_text(encoding="utf-8"))
        project["hardware"]["pump"]["port"] = "COM4"
        project["hardware"]["valve"]["port"] = "COM5"
        return {"project": project, "acknowledgements": {"routing": True, "primed": True, "pulsed": True}}

    def request(self, method, path, data=None, headers=None, raw=None):
        client = HTTPConnection("127.0.0.1", self.server.server_port, timeout=2)
        common = {"Origin": self.server.origin, "X-Microwell-Token": self.server.token,
                  "Content-Type": "application/json"}
        common.update(headers or {})
        body = raw if raw is not None else (json.dumps(data) if data is not None else None)
        client.request(method, path, body, common)
        response = client.getresponse()
        status, text = response.status, response.read().decode()
        client.close()
        return status, json.loads(text) if text.startswith(("{", "[")) else text

    def test_editor_and_info_never_open_serial(self):
        self.assertEqual(self.request("GET", "/")[0], 200)
        status, info = self.request("GET", "/api/info")
        self.assertEqual(status, 200)
        self.assertTrue(info["hardware_execution_ready"])
        self.assertFalse(info["hardware_validated"])
        self.assertEqual(info["version"], "0.1.8")
        self.assertIn("segmented_priming", info["capabilities"])
        self.assertEqual(self.fake.calls, [])
        self.assertEqual(self.runner.calls, [])

    def test_ports_are_normalized(self):
        status, data = self.request("GET", "/api/ports")
        self.assertEqual(status, 200)
        self.assertEqual(data["ports"][0]["device"], "COM4")
        self.assertEqual(self.fake.calls, [("ports",)])

    def test_read_call_has_no_stop(self):
        status, data = self.request("POST", "/api/probe", {"device": "valve", "port": "COM4", "address": 128})
        self.assertEqual(status, 200)
        self.assertFalse(data["hardware_execution_ready"])
        self.assertEqual(self.fake.calls, [("read", "COM4", 128, "valve", 9600)])

    def test_usb_pairing_is_explicit_and_unavailable_during_run(self):
        config = self.run_payload()["project"]["hardware"]
        payload = dict(pump=config["pump"], valve=config["valve"], ports=["COM5", "COM4"])
        status, data = self.request("POST", "/api/pair", payload)
        self.assertEqual(status, 200)
        self.assertEqual(data["pump"]["port"], "COM4")
        self.runner.status["state"] = "running"
        self.assertEqual(self.request("POST", "/api/pair", payload)[0], 409)
        self.assertEqual(self.fake.calls, [("pair", ["COM5", "COM4"])])

    def test_wiring_constraint_is_enforced_on_server_before_serial(self):
        payload = self.run_payload()
        payload["wiring"] = "shared"
        self.assertEqual(self.request("POST", "/api/run", payload)[0], 400)
        payload["project"]["hardware"]["valve"].update(port="com4", address=129)
        payload["wiring"] = "isolated"
        self.assertEqual(self.request("POST", "/api/run", payload)[0], 400)
        self.assertEqual(self.fake.calls, [])
        self.assertEqual(self.runner.calls, [])
        payload["wiring"] = "shared"
        self.assertEqual(self.request("POST", "/api/run", payload)[0], 200)

    def test_prime_uses_existing_run_lock_and_its_own_acknowledgements(self):
        payload = self.run_payload()
        payload["wiring"] = "isolated"
        prime = dict(id="prime-1", type="prime", sourcePort=2, wastePort=8,
                     volumeUl=540, strokeUl=250, flowUlMin=60)
        payload["project"]["steps"] = [prime]
        self.assertEqual(self.request("POST", "/api/run", payload)[0], 400)
        payload["acknowledgements"] = dict(primeRouting=True, primeZero=True, primeWaste=True)
        self.assertEqual(self.request("POST", "/api/run", payload, {"X-Microwell-Token": ""})[0], 403)
        self.assertEqual(self.request("POST", "/api/run", dict(payload, wiring="shared"))[0], 400)
        self.assertEqual(self.runner.calls, [])
        status, data = self.request("POST", "/api/run", payload)
        self.assertEqual(status, 200)
        self.assertEqual(data["projectSnapshot"]["steps"], [prime])
        self.assertEqual(self.request("POST", "/api/run", self.run_payload())[0], 409)
        self.assertEqual(self.request("POST", "/api/run-stop", {})[1]["state"], "stopping")
        self.assertEqual([call[0] for call in self.runner.calls], ["run", "cancel"])
        self.assertEqual(self.fake.calls, [])

    def test_recovery_uses_checked_connections_and_requires_valid_session(self):
        config = self.run_payload()["project"]["hardware"]
        self.runner.status.update(state="fault", recoveryRequired=True)
        payload = dict(pump=config["pump"], valve=config["valve"], wiring="isolated", confirmed=True)
        for endpoint in ("/api/recover", "/api/pair"):
            self.assertEqual(self.request("POST", endpoint, payload, {"X-Microwell-Token": ""})[0], 403)
            self.assertEqual(self.request("POST", endpoint, dict(payload, commands=[1]))[0], 400)
        self.assertEqual(self.runner.calls, [])
        self.assertEqual(self.request("POST", "/api/recover", payload)[1]["state"], "idle")
        self.assertEqual(self.runner.calls, [("recover", {"pump": config["pump"], "valve": config["valve"]}, "isolated", True)])
        self.assertEqual(self.fake.calls, [])

    def test_stop_ack_is_not_physical_confirmation(self):
        status, data = self.request("POST", "/api/stop", {"port": "COM4", "address": 128})
        self.assertEqual(status, 200)
        self.assertTrue(data["command_acknowledged"])
        self.assertFalse(data["physical_stop_confirmed"])
        self.assertEqual(len(self.fake.calls), 1)

    def test_lost_stop_ack_is_not_retried(self):
        self.fake.fail_stop = True
        status, data = self.request("POST", "/api/stop", {"port": "COM4", "address": 128})
        self.assertEqual(status, 503)
        self.assertTrue(data["command_may_have_executed"])
        self.assertFalse(data["physical_stop_confirmed"])
        self.assertEqual(len(self.fake.calls), 1)

    def test_wrong_origin_or_token_is_blocked_before_serial(self):
        for headers in ({"Origin": "https://example.org"}, {"X-Microwell-Token": "wrong"}, {"Origin": ""}):
            with self.subTest(headers=headers):
                status, _ = self.request("POST", "/api/stop", {"port": "COM4", "address": 128}, headers)
                self.assertEqual(status, 403)
        self.assertEqual(self.fake.calls, [])

    def test_wrong_host_is_blocked(self):
        self.assertEqual(self.request("GET", "/api/info", headers={"Host": "rebind.example"})[0], 403)
        self.assertEqual(self.fake.calls, [])

    def test_invalid_addresses_and_baud_never_reach_serial(self):
        for address in (0, 127, 248, True, 128.5, "128", None):
            with self.subTest(address=address):
                self.assertEqual(self.request("POST", "/api/probe", {"device": "pump", "port": "COM4", "address": address})[0], 400)
        self.assertEqual(self.request("POST", "/api/probe", {"device": "pump", "port": "COM4", "address": 128, "baudrate": True})[0], 400)
        self.assertEqual(self.fake.calls, [])

    def test_missing_and_nonfinite_fields_are_rejected(self):
        for raw in ('{}', '[]', '{"port":"COM4","address":NaN}', '{broken'):
            self.assertEqual(self.request("POST", "/api/probe", raw=raw)[0], 400)
        self.assertEqual(self.fake.calls, [])

    def test_no_raw_write_home_or_automatic_continue_endpoint(self):
        for path in ("/api/write", "/api/home", "/api/select", "/api/continue"):
            self.assertEqual(self.request("POST", path, {})[0], 404)
        self.assertEqual(self.fake.calls, [])

    def test_run_accepts_project_snapshot_only_after_acknowledgements(self):
        status, data = self.request("POST", "/api/run", self.run_payload())
        self.assertEqual(status, 200)
        self.assertEqual(data["state"], "preflight")
        self.assertFalse(data["physicalStopConfirmed"])
        self.assertEqual(len(self.runner.calls), 1)
        self.assertEqual(self.fake.calls, [])

    def test_run_rejects_missing_acknowledgement_or_raw_commands(self):
        for key in ("routing", "primed", "pulsed"):
            payload = self.run_payload()
            payload["acknowledgements"][key] = False
            self.assertEqual(self.request("POST", "/api/run", payload)[0], 400)
        payload = self.run_payload()
        payload["commands"] = [{"register": 4, "value": 65535}]
        self.assertEqual(self.request("POST", "/api/run", payload)[0], 400)
        self.assertEqual(self.runner.calls, [])
        self.assertEqual(self.fake.calls, [])

    def test_run_uses_existing_origin_and_token_protection(self):
        for headers in ({"Origin": "https://example.org"}, {"X-Microwell-Token": "wrong"}):
            self.assertEqual(self.request("POST", "/api/run", self.run_payload(), headers)[0], 403)
        self.assertEqual(self.runner.calls, [])

    def test_run_status_does_not_open_serial_or_restart(self):
        self.runner.status = {"state": "fault", "error": "ACK unknown", "events": [], "physicalStopConfirmed": False}
        status, data = self.request("GET", "/api/run-status")
        self.assertEqual(status, 200)
        self.assertEqual(data["state"], "fault")
        self.assertEqual(self.fake.calls, [])
        self.assertEqual(self.runner.calls, [])

    def test_active_run_blocks_probe_and_second_start(self):
        self.runner.status["state"] = "running"
        self.assertEqual(self.request("POST", "/api/probe", {"device": "pump", "port": "COM4", "address": 128})[0], 409)
        self.assertEqual(self.request("POST", "/api/run", self.run_payload())[0], 409)
        self.assertEqual(self.fake.calls, [])
        self.assertEqual(self.runner.calls, [])

    def test_run_stop_cancels_worker_without_parallel_serial_write(self):
        self.runner.status["state"] = "running"
        status, data = self.request("POST", "/api/run-stop", {})
        self.assertEqual(status, 200)
        self.assertEqual(data["state"], "stopping")
        self.assertFalse(data["physicalStopConfirmed"])
        self.assertEqual(self.runner.calls, [("cancel",)])
        self.assertEqual(self.fake.calls, [])

    def test_manual_stop_during_run_is_routed_to_worker(self):
        self.runner.status["state"] = "running"
        status, data = self.request("POST", "/api/stop", {"port": "COM4", "address": 128})
        self.assertEqual(status, 200)
        self.assertEqual(data["state"], "stopping")
        self.assertFalse(data["command_acknowledged"])
        self.assertEqual(self.runner.calls, [("cancel",)])
        self.assertEqual(self.fake.calls, [])

    def test_valve_cannot_receive_pump_stop(self):
        status, _ = self.request("POST", "/api/stop", {"port": "COM4", "address": 128, "device": "valve"})
        self.assertEqual(status, 400)
        self.assertEqual(self.fake.calls, [])

    def test_static_paths_are_allowlisted(self):
        for name in ("archive.js", "flowmap.js", "templates.js", "prime.js", "calibration.js", "inventory.js", "liquids.js"):
            self.assertEqual(self.request("GET", "/" + name), (200, "// " + name))
        for path in ("/../hardware.py", "/%2e%2e/hardware.py", "/app.py", "/requirements-hardware.txt", "/unlisted.js"):
            self.assertEqual(self.request("GET", path)[0], 404)
        self.assertEqual(self.fake.calls, [])
        self.assertEqual(self.runner.calls, [])

    def test_content_type_and_size(self):
        self.assertEqual(self.request("POST", "/api/probe", {}, {"Content-Type": "text/plain"})[0], 415)
        self.assertEqual(self.request("POST", "/api/probe", raw="", headers={"Content-Length": str(app.BODY_LIMIT + 1)})[0], 413)
        self.assertEqual(self.fake.calls, [])


if __name__ == "__main__":
    unittest.main()
