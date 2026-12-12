"""Adapter churn with same-address, same-model RTU replies. No real USB ports."""
from contextlib import ExitStack
import unittest
from unittest.mock import patch

import executor
import hardware
from modbus import read_request, write_request
from test_executor import ACK, ClockRunner, FakeClock, project
from test_hardware import FakeSerial, read_reply


class HotplugTests(unittest.TestCase):
    def setUp(self):
        self.config = project()["hardware"]
        self.ports = [
            {"port": self.config[role]["port"], "serial_number": role, "location": "1-" + str(i),
             "vid": 1, "pid": 2, "hardware_id": "USB"}
            for i, role in enumerate(("pump", "valve"))
        ]
        self.config["usbPairing"] = {
            role: dict(self.config[role], **adapter)
            for role, adapter in zip(("pump", "valve"), self.ports)
        }
        self.driver = executor.SerialDriver(self.config)
        self.serial = {}
        self.pump_error = 0
        self.valve_port = 1
        self.after_write = None
        self.clock = FakeClock()
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.enumerate = stack.enter_context(patch("hardware.enumerate_ports", return_value=self.ports))
        stack.enter_context(patch("modbus._serial_factory", side_effect=self.open_port))
        stack.enter_context(patch("executor.time.monotonic", new=self.clock))
        stack.enter_context(patch("modbus.time.sleep"))
        self.driver.identify()

    def open_port(self, *, port, **kwargs):
        if port not in self.serial:
            def reply(request):
                if request[1] == 6:
                    if self.after_write:
                        self.after_write()
                    return request
                register = int.from_bytes(request[2:4], "big")
                count = int.from_bytes(request[4:6], "big")
                if register == 0x001B:
                    kind, error = (0x0200, self.pump_error) if port == "COM5" else (8, 0)
                    return read_reply(128, [128, 4, kind, 1, error][:count])
                return read_reply(128, [0, 0] if port == "COM5" else [self.valve_port] * 2)
            self.serial[port] = FakeSerial([reply] * 50)
        return self.serial[port]

    def writes(self, port="COM5"):
        return [request for request in self.serial[port].writes if request[1] == 6]

    def test_same_model_replacement_between_preflight_and_aspiration(self):
        self.ports[0]["serial_number"] = "new"
        with self.assertRaisesRegex(hardware.HardwareError, "USB pairing changed") as caught:
            self.driver.move(5, 60)
        self.assertEqual(caught.exception.device, "pump")
        self.assertEqual(self.writes(), [])

    def test_worker_cancels_after_speed_if_valve_is_replaced_and_stops_original_pump_once(self):
        self.valve_port = 2
        self.after_write = lambda: self.ports[1].update(serial_number="new")
        runner = ClockRunner(executor.SerialDriver, self.clock)
        candidate = project()
        candidate["hardware"] = self.config
        with patch("executor.PowerGuard"):
            runner.start(candidate, ACK)
            runner.thread.join(2)
        self.assertFalse(runner.thread.is_alive())
        status = runner.snapshot()
        self.assertEqual(status["state"], "fault")
        self.assertEqual(status["faultDevice"], "valve")
        self.assertTrue(status["recoveryRequired"])
        self.assertTrue(status["stopAcknowledged"])
        self.assertFalse(status["physicalStopConfirmed"])
        self.assertEqual(self.writes(), [write_request(128, 7, 2), write_request(128, 8, 0)])
        self.assertEqual(self.writes("COM6"), [])

    def test_missing_valve_blocks_pump_target_after_speed_but_not_pump_stop(self):
        self.after_write = lambda: self.ports.pop()
        with self.assertRaisesRegex(hardware.HardwareError, "missing or duplicated") as caught:
            self.driver.move(5, 60)
        self.assertEqual(caught.exception.device, "valve")
        self.assertEqual(self.writes(), [write_request(128, 7, 1)])
        self.after_write = None
        self.assertTrue(self.driver.stop()["command_acknowledged"])
        self.assertEqual(self.writes(), [write_request(128, 7, 1), write_request(128, 8, 0)])

    def test_valve_write_blocked_if_original_pump_gone(self):
        self.ports.pop(0)
        with self.assertRaises(hardware.HardwareError) as caught:
            self.driver.select(2)
        self.assertEqual(caught.exception.device, "pump")
        self.assertEqual(self.writes("COM6"), [])

    def test_relocated_valve_blocks_selection(self):
        self.ports[1]["location"] = "3-1"
        with self.assertRaises(hardware.HardwareError) as caught:
            self.driver.select(2)
        self.assertEqual(caught.exception.device, "valve")
        self.assertEqual(self.writes("COM6"), [])

    def test_same_model_replacement_blocks_stop_command(self):
        self.ports[0]["serial_number"] = "new"
        with self.assertRaisesRegex(hardware.HardwareError, "USB pairing changed") as caught:
            self.driver.stop()
        self.assertFalse(caught.exception.command_may_have_executed)
        self.assertEqual(self.writes(), [])

    def test_manual_stop_missing_pump_binding_never_writes(self):
        with self.assertRaises(hardware.HardwareError):
            hardware.stop_pump("COM5", 128, usb_pairing={})
        self.assertEqual(self.writes(), [])

    def test_stop_checks_only_original_pump_even_if_error_register_nonzero(self):
        self.pump_error = 2
        with self.assertRaisesRegex(executor.ExecutionError, "error register"):
            self.driver.move(5, 60)
        self.ports.pop(1)
        # A nonzero error at 0x001F must not bar a STOP. Read only 0x001B..0x001D.
        serial = self.serial["COM5"]
        result = self.driver.stop()
        self.assertTrue(result["command_acknowledged"])
        self.assertFalse(result["physical_stop_confirmed"])
        self.assertEqual(serial.writes[-2:], [read_request(128, 0x001B, 3), write_request(128, 8, 0)])
        self.assertEqual(self.writes(), [write_request(128, 8, 0)])

    def test_stop_requested_during_usb_enumeration_prevents_target(self):
        self.enumerate.reset_mock()

        def cancel_if_requested():
            if self.enumerate.call_count >= 2:
                raise executor.Cancelled("Stop during second USB check")

        with self.assertRaises(executor.Cancelled):
            self.driver.move(5, 60, check_cancel=cancel_if_requested)
        self.assertEqual(self.writes(), [write_request(128, 7, 1)])

    def test_stop_response_lost_no_retry(self):
        self.serial["COM5"].replies = [read_reply(128, [128, 4, 0x0200])]
        with self.assertRaises(hardware.HardwareError) as caught:
            self.driver.stop()
        self.assertTrue(caught.exception.command_may_have_executed)
        self.assertEqual(self.writes(), [write_request(128, 8, 0)])

    def test_readback_rechecks_usb_periodically_with_no_extra_rtu_queries(self):
        self.enumerate.reset_mock()
        self.assertEqual(self.driver.state("pump"), (0, 0))
        self.assertEqual(self.driver.state("valve"), (1, 1))
        self.enumerate.assert_not_called()
        self.ports[1]["hardware_id"] = "changed"
        self.clock.advance(executor.MONITOR_INTERVAL)
        with self.assertRaises(hardware.HardwareError) as caught:
            self.driver.state("pump")
        self.assertEqual(caught.exception.device, "valve")
        self.enumerate.assert_called_once()
        self.assertEqual(self.writes(), [])
        self.assertEqual(self.writes("COM6"), [])

    def test_legacy_connection_does_not_enumerate(self):
        self.enumerate.reset_mock()
        del self.config["usbPairing"]
        self.driver.identify()
        self.clock.advance(2)
        self.driver.state("pump")
        self.driver.select(2)
        self.driver.move(5, 60)
        self.driver.stop()
        self.enumerate.assert_not_called()
        self.assertEqual(self.writes("COM6"), [write_request(128, 2, 2)])
        self.assertEqual(self.writes(), [write_request(128, 7, 1), write_request(128, 4, 5), write_request(128, 8, 0)])


if __name__ == "__main__":
    unittest.main()
