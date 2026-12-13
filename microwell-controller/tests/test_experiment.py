"""Manual gates, complete research records and authenticated local access; no serial I/O."""
from copy import deepcopy
from http.client import HTTPConnection
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
import uuid

import app
import executor
from modbus import ModbusError
from run_record import RunRecord
from test_executor import ACK, ClockRunner, FakeClock, FakeDriver, project
from test_prime_executor import PRIME_ACK


DETAILS = {"id": "EXP-001", "chipId": "A-3", "operator": "陳", "notes": "試跑\n重測"}
GATE = {"type": "checkpoint", "id": "verify", "label": "核對 P1 管路"}


def experiment():
    job = project()
    job["experiment"] = DETAILS.copy()
    job["hardware"]["tubing"] = {"innerDiameterMm": 0.8, "commonCm": 20, "portsCm": {}}
    job["steps"].insert(0, GATE.copy())
    return job


class ExperimentTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.clock = FakeClock()
        self.driver = FakeDriver(self.clock)
        self.runner = ClockRunner(lambda _: self.driver, self.clock)
        self.runner.app_version = app.VERSION
        self.runner.record = RunRecord(self.root)
        self.addCleanup(self.runner.shutdown)
        self.job = experiment()

    def run_job(self, job=None, ack=ACK):
        self.runner.start(job or self.job, ack)
        self.runner.thread.join(3)
        if self.runner.thread.is_alive():
            self.runner.shutdown()
            self.fail("unexpected pending gate")
        return self.runner.snapshot()

    def file(self, status, suffix):
        return self.root / "runs" / (status["runId"] + suffix)

    def test_invalid_fields_never_arm_hardware(self):
        executor.validate_project(project(), ACK)  # existing files remain usable
        for field, value in (("id", " "), ("id", "x" * 65), ("chipId", 7), ("chipId", "x" * 65),
                             ("operator", "x" * 65), ("notes", "x" * 501), ("id", "🧪" * 33), ("notes", "\ud800"),
                             ("unexpected", "x")):
            job = experiment()
            job["experiment"][field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.runner.start(job, ACK)
        for bad in (None, {}, {"id": "x"}, []):
            job = experiment()
            job["experiment"] = bad
            with self.assertRaises(ValueError):
                self.runner.start(job, ACK)
        for values in ({"id": " "}, {"id": "infuse-1"}, {"id": "x" * 129}, {"label": " "},
                       {"label": "x" * 121}, {"label": False}, {"durationSec": 3}, {"autoResume": True}):
            job = experiment()
            job["steps"][0].update(values)
            with self.assertRaises(ValueError):
                self.runner.start(job, ACK)
        self.assertEqual(self.driver.reads, [])

    def test_no_elapsed_time_can_open_a_gate_or_skip_the_second_one(self):
        self.job["steps"].insert(1, dict(GATE, id="second"))
        gates = []

        def confirm_late(seconds, runner):
            pending = runner.snapshot()["checkpoint"]
            if not pending:
                return
            self.assertEqual(self.driver.commands, [])
            gates.append(pending["stepId"])
            if len(gates) % 4:
                return
            status = runner.snapshot()
            self.assertEqual(status["phase"], "checkpoint")
            self.assertEqual(status["state"], "running")
            self.assertIsNone(status["motion"])
            self.assertIsNone(status["motionPort"])
            self.assertEqual(pending["label"], GATE["label"])
            with self.assertRaises(executor.ExecutionError):
                runner.confirm("older", pending["stepId"])
            with self.assertRaises(executor.ExecutionError):
                runner.confirm(status["runId"], "other")
            result = runner.confirm(status["runId"], pending["stepId"])
            self.assertIsNone(result["checkpoint"])
            with self.assertRaises(executor.ExecutionError):
                runner.confirm(status["runId"], pending["stepId"])

        self.runner.on_wait = confirm_late
        result = self.run_job()
        self.assertEqual(result["state"], "completed", result["error"])
        self.assertEqual(gates, ["verify"] * 4 + ["second"] * 4)
        events = [e["kind"] for e in result["events"] if e.get("kind", "").startswith("checkpoint")]
        self.assertEqual(events, ["checkpoint_waiting", "checkpoint_confirmed"] * 2)
        self.assertEqual(len(self.driver.moves), 4)
        self.assertGreaterEqual(self.driver.reads.count("pump"), 8)
        self.assertGreaterEqual(self.driver.reads.count("valve"), 8)

    def test_checkpoint_device_disconnect_or_drift_blocks_all_moves(self):
        for device in ("pump", "valve"):
            with self.subTest(device=device):
                def unplug(current, driver):
                    if current == device and self.runner.status.get("checkpoint"):
                        raise ModbusError("USB unplugged")
                self.driver.on_state = unplug
                result = self.run_job()
                self.assertEqual(result["state"], "fault")
                self.assertEqual(result["faultDevice"], device)
                self.assertTrue(result["recoveryRequired"])
                self.assertIsNone(result["checkpoint"])
                self.assertEqual(self.driver.commands, [])
                with self.assertRaises(executor.ExecutionError):
                    self.runner.confirm(result["runId"], GATE["id"])
                self.driver.on_state = None
                self.runner.recover(self.job["hardware"], "isolated", True)
        def drift(seconds, runner):
            if runner.status.get("checkpoint"):
                runner.confirm(runner.status["runId"], GATE["id"])
                self.driver.valve = (2, 2)
        self.runner.on_wait = drift
        result = self.run_job()
        self.assertEqual(result["state"], "fault")
        self.assertEqual(self.driver.commands, [])

    def test_stop_at_checkpoint_before_second_infusion_then_recover(self):
        self.job["steps"].insert(0, dict(project()["steps"][0], id="first"))
        def cancel(seconds, runner):
            if runner.status.get("checkpoint"):
                status = runner.stop()
                self.assertIsNone(status["checkpoint"])
                with self.assertRaises(executor.ExecutionError):
                    runner.confirm(status["runId"], GATE["id"])
        self.runner.on_wait = cancel
        status = self.run_job()
        self.assertEqual(status["state"], "stopped")
        self.assertEqual(status["archiveState"], "incomplete")
        self.assertEqual(len(self.driver.moves), 4)
        self.assertEqual(self.driver.stop_calls, 1)
        restarted = executor.Runner(lambda _: self.driver, storage=self.root)
        self.assertEqual(restarted.snapshot()["runId"], status["runId"])
        self.assertEqual(restarted.snapshot()["archiveState"], "incomplete")
        restarted.recover(self.job["hardware"], "isolated", True)
        archive = restarted.archive(status["runId"])
        self.assertEqual(archive["archiveState"], "incomplete")
        self.assertEqual(archive["summary"]["state"], "stopped")
        self.assertEqual(len(self.driver.moves), 4)

    def test_archive_reconstructs_each_run_even_with_over_1000_events(self):
        job = experiment()
        base = job["steps"][1]
        job["steps"] = [dict(base, id=str(i)) for i in range(180)]
        original = deepcopy(job)
        first = self.run_job(job)
        self.assertTrue(first["eventsTruncated"])
        self.assertEqual(first["archiveState"], "complete")
        job["experiment"]["notes"] = "changed"
        job["ports"][0]["name"] = "Other inlet"
        second = self.run_job(job)
        self.assertNotEqual(first["runId"], second["runId"])
        restarted = executor.Runner(storage=self.root)
        for result, expected in ((first, original), (second, job)):
            archive = restarted.archive(result["runId"])
            self.assertEqual(archive["archiveState"], "complete")
            self.assertEqual(archive["appVersion"], app.VERSION)
            self.assertEqual(archive["projectSnapshot"], expected)
            self.assertEqual(archive["acknowledgements"], ACK)
            self.assertGreater(len(archive["events"]), 1000)
            self.assertEqual(archive["manifest"]["eventCount"], len(archive["events"]))
            self.assertEqual(archive["summary"]["state"], "completed")
            self.assertEqual(archive["summary"]["formalVolumeUl"], 180 * base["volumeUl"])
            self.assertEqual(archive["events"][-1]["summary"], archive["summary"])

    def test_priming_does_not_inherit_protocol_acknowledgements(self):
        self.job["steps"] = [{"id": "prime", "type": "prime", "sourcePort": 2, "wastePort": 8,
                              "strokeUl": 200, "volumeUl": 333, "flowUlMin": 120}]
        result = self.run_job(ack=PRIME_ACK)
        archive = self.runner.archive(result["runId"])
        self.assertEqual(archive["acknowledgements"], PRIME_ACK)
        self.assertEqual(archive["summary"]["primeDischargedUl"], 333)
        self.assertEqual(archive["projectSnapshot"]["experiment"], DETAILS)

    def test_read_detects_truncated_or_changed_files_even_after_relaunch(self):
        for suffix in (".snapshot.json", ".jsonl", ".manifest.json"):
            result = self.run_job(project())
            path = self.file(result, suffix)
            if suffix == ".snapshot.json":
                path.write_bytes(path.read_bytes().replace(b"COM5", b"COM7"))
            else:
                path.write_bytes(path.read_bytes()[:-9])
            archive = executor.Runner(storage=self.root).archive(result["runId"])
            self.assertEqual(archive["archiveState"], "incomplete")
            self.assertGreater(len(archive["events"]), 0)

    def test_failed_last_event_does_not_unlock_or_report_complete(self):
        append = self.runner.record.append
        def fail(entry):
            if entry.get("summary", {}).get("state") == "completed":
                raise OSError("Disk full")
            append(entry)
        with patch.object(self.runner.record, "append", side_effect=fail):
            status = self.run_job(project())
        self.assertEqual(status["state"], "fault")
        self.assertEqual(status["archiveState"], "incomplete")
        self.assertTrue(self.runner.record.marker.exists())
        self.assertFalse(self.file(status, ".manifest.json").exists())
        self.assertEqual(self.runner.archive(status["runId"])["archiveState"], "incomplete")
        self.assertEqual(self.driver.stop_calls, 1)
        with self.assertRaises(executor.ExecutionError):
            self.runner.start(project(), ACK)

    def test_snapshot_damage_before_finalization_keeps_recovery_marker(self):
        def damage(*_):
            path = self.file(self.runner.status, ".snapshot.json")
            path.write_bytes(b"{}")
        self.driver.on_move = damage
        result = self.run_job(project())
        self.assertEqual(result["state"], "fault")
        self.assertTrue(self.runner.record.marker.exists())
        self.assertEqual(result["archiveState"], "incomplete")
        self.assertFalse(self.file(result, ".manifest.json").exists())

    def test_cannot_persist_snapshot_never_moves_or_arms(self):
        with patch.object(self.runner.record, "prepare", side_effect=OSError("Disk full")):
            status = self.run_job()
        self.assertEqual(status["state"], "fault")
        self.assertEqual(status["archiveState"], "unavailable")
        self.assertFalse(self.runner.record.marker.exists())
        self.assertEqual(self.driver.commands, [])

    def test_authenticated_confirm_and_download_routes(self):
        gate, release = threading.Event(), threading.Event()
        def block(seconds, runner):
            if runner.status.get("checkpoint"):
                gate.set()
                if not release.wait(4):
                    runner.stop()
        self.runner.on_wait = block
        server = app.LocalServer(0, runner=self.runner)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def post(path, body, token=server.token):
            http = HTTPConnection("127.0.0.1", server.server_port, timeout=2)
            try:
                http.request("POST", "/api/run-" + path, json.dumps(body), {
                    "Content-Type": "application/json", "Origin": server.origin, "X-Microwell-Token": token})
                response = http.getresponse()
                return response.status, json.loads(response.read())
            finally:
                http.close()

        try:
            first = self.runner.start(self.job, ACK)
            self.assertTrue(gate.wait(2))
            get = {"runId": first["runId"]}
            confirm = dict(get, stepId=GATE["id"])
            self.assertEqual(post("archive", get, "bad")[0], 403)
            self.assertEqual(post("archive", get)[0], 409)
            self.assertEqual(post("confirm", confirm, "bad")[0], 403)
            self.assertEqual(post("confirm", dict(confirm, auto=True))[0], 400)
            self.assertEqual(post("confirm", dict(confirm, stepId="wrong"))[0], 409)
            self.assertEqual(post("confirm", confirm)[0], 200)
            self.assertEqual(post("confirm", confirm)[0], 409)
            release.set()
            self.runner.thread.join(2)
            self.assertEqual(post("confirm", confirm)[0], 409)
            for invalid in (None, 3, "../id", str(uuid.uuid4()) + "/../../id", "C:\\input"):
                self.assertEqual(post("archive", {"runId": invalid})[0], 400)
            self.assertEqual(post("archive", {"runId": str(uuid.uuid4())})[0], 409)
            status, archive = post("archive", get)
            self.assertEqual(status, 200)
            self.assertEqual(archive["archiveState"], "complete")
            self.assertEqual(archive["projectSnapshot"], self.job)
            self.assertEqual(len(self.driver.moves), 4)
        finally:
            release.set()
            server.shutdown()
            thread.join(1)
            server.server_close()
