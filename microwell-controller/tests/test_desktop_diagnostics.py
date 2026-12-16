"""Exercise the desktop diagnostic against simulated serial bytes, never hardware."""
import json
import unittest
from unittest.mock import Mock, patch

import executor
from desktop.diagnostics import diagnose
from modbus import frame, read_request
from test_executor import ACK, ClockRunner, FakeClock, FakeDriver, project


def reply(*words, address=128):
    payload = b"".join(word.to_bytes(2, "big") for word in words)
    return frame(bytes((address, 3, len(payload))) + payload)


class DiagnosticTests(unittest.TestCase):
    def replay(self, replies, *, device="valve", port="COM5", address=128, baudrate=9600):
        """Record every request independently of the diagnostic's own trace."""
        serial = Mock(in_waiting=0)
        requests = []
        data = bytearray()

        def write(request):
            requests.append(bytes(request))
            data.extend(replies[len(requests) - 1])
            return len(request)

        def read(size):
            # Split replies across reads, including the three-byte prefix.
            chunk = data[:min(size, 2)]
            del data[:len(chunk)]
            return bytes(chunk)

        serial.write.side_effect = write
        serial.read.side_effect = read
        with patch("modbus._serial_factory", return_value=serial) as factory:
            result = diagnose(device=device, port=port, address=address, baudrate=baudrate)
        factory.assert_called_once()
        serial.close.assert_called_once()
        self.assertEqual(factory.call_args.kwargs["port"], port)
        self.assertEqual(factory.call_args.kwargs["baudrate"], baudrate)
        self.assertEqual((result["device"], result["port"], result["address"], result["baudrate"]),
                         (device, port, address, baudrate))
        ranges = [(0x001B, 5), (0x001D, 1), (3 if device == "pump" else 1, 2)][:len(replies)]
        self.assertEqual(requests, [read_request(address, reg, count) for reg, count in ranges])
        self.assertTrue(all(req[1] == 3 for req in requests))
        self.assertEqual(len(result["frames"]), len(requests))
        for item, spec, request, response in zip(result["frames"], ranges, requests, replies):
            self.assertEqual((item["register"], item["count"]), spec)
            self.assertEqual(item["tx_hex"].lower(), request.hex(" "))
            self.assertEqual(item["rx_hex"].lower(), response.hex(" "))
        self.assertIs(result["hardware_execution_ready"], False)
        json.dumps(result, allow_nan=False)
        return result

    def test_pump_250_ul_and_valve_type_one_at_reset(self):
        # Reproduce the two identity blocks. Single reads are simulated independently.
        for device, port, kind, expected in (("pump", "COM4", 512, True), ("valve", "COM5", 1, False)):
            with self.subTest(device=device):
                block = [128, 4, kind, 256, 0]
                result = self.replay([reply(*block), reply(kind), reply(0, 0)], device=device, port=port)
                self.assertTrue(result["complete"])
                self.assertIsNone(result["error"])
                self.assertTrue(result["address_matches"])
                self.assertEqual(result["error_raw"], 0)
                self.assertEqual(result["position"], [0, 0])
                self.assertEqual((result["block_type"], result["single_type"]), (kind, kind))
                self.assertIs(result["type_matches_expected"], expected)
                self.assertEqual([f["values"] for f in result["frames"]], [block, [kind], [0, 0]])

    def test_conflicting_reads_do_not_select_the_more_convenient_value(self):
        for block, single in ((1, 8), (8, 1)):
            with self.subTest(block=block):
                result = self.replay([reply(128, 4, block, 256, 0), reply(single), reply(1, 1)])
                self.assertTrue(result["complete"])
                self.assertEqual((result["block_type"], result["single_type"]), (block, single))
                self.assertFalse(result["type_matches_expected"])

    def test_pump_recognizes_high_byte_but_checks_entire_word_for_consistency(self):
        for block, single, expected in ((513, 513, True), (512, 513, False), (256, 256, False)):
            with self.subTest(block=block, single=single):
                result = self.replay([reply(128, 4, block, 256, 0), reply(single), reply(0, 0)],
                                     device="pump", port="COM4")
                self.assertIs(result["type_matches_expected"], expected)

    def test_correct_type_alone_does_not_verify_position_or_authorize_motion(self):
        for current, target in ((0, 0), (1, 2), (8, 8), (9, 9)):
            with self.subTest(current=current, target=target):
                result = self.replay([reply(128, 4, 8, 256, 0), reply(8), reply(current, target)])
                self.assertTrue(result["complete"])
                self.assertTrue(result["type_matches_expected"])
                self.assertEqual(result["position"], [current, target])

    def test_station_and_error_register_are_separate_from_transport(self):
        result = self.replay([reply(128, 5, 8, 256, 12, address=129),
                              reply(8, address=129), reply(2, 2, address=129)],
                             port="COM17", address=129, baudrate=19200)
        self.assertTrue(result["complete"])
        self.assertFalse(result["address_matches"])
        self.assertEqual(result["error_raw"], 12)

    def test_bad_second_response_preserves_evidence_and_stops_without_retry(self):
        block = reply(128, 4, 8, 256, 0)
        good = reply(8)
        bad_crc = good[:-1] + bytes([good[-1] ^ 1])
        for invalid in (b"", good[:2], good[:-1], bad_crc, frame(bytes((128, 0x83, 2)))):
            with self.subTest(response=invalid):
                result = self.replay([block, invalid])
                self.assertFalse(result["complete"])
                self.assertTrue(result["error"])
                self.assertEqual(result["block_type"], 8)
                self.assertIsNone(result["single_type"])
                self.assertFalse(result["type_matches_expected"])
                self.assertIsNone(result["frames"][-1]["values"])
                self.assertIsNone(result["position"])

    def test_failed_first_read_never_fabricates_normal_device_state(self):
        result = self.replay([b""])
        self.assertFalse(result["complete"])
        self.assertTrue(result["error"])
        for key in ("block_type", "single_type", "error_raw", "position"):
            self.assertIsNone(result[key])

    def test_unavailable_serial_port_can_still_export_failure(self):
        with patch("modbus._serial_factory", side_effect=OSError("busy")) as factory:
            result = diagnose(device="valve", port="COM5", address=128)
        factory.assert_called_once()
        self.assertFalse(result["complete"])
        self.assertTrue(result["error"])
        self.assertEqual(result["frames"], [])
        self.assertIs(result["hardware_execution_ready"], False)
        json.dumps(result, allow_nan=False)

    def test_invalid_settings_do_not_open_a_serial_port(self):
        with patch("modbus._serial_factory") as factory:
            for args in (("other", "COM5", 128), ("valve", "", 128), ("valve", "COM5", 127),
                         ("valve", "COM5", 0), ("pump", "COM4", 128, 8888)):
                with self.subTest(args=args), self.assertRaises(ValueError):
                    diagnose(*args)
            factory.assert_not_called()


class PreflightTests(unittest.TestCase):
    def test_observed_type_is_not_whitelisted_for_motion(self):
        bus = Mock()
        bus.read_registers.return_value = [128, 4, 1, 256, 0]
        driver = executor.SerialDriver(project()["hardware"])
        with self.assertRaises(executor.ExecutionError):
            driver._check_identity(bus, "valve")
        bus.write_register.assert_not_called()

    def test_reset_is_still_not_a_confirmed_routing_position(self):
        clock = FakeClock()
        driver = FakeDriver(clock)
        driver.valve = (0, 0)
        runner = ClockRunner(lambda _: driver, clock)
        self.addCleanup(runner.shutdown)
        with patch("executor.PowerGuard") as power:
            power.return_value.start.return_value = True
            runner.start(project(), ACK)
            runner.thread.join(3)
            self.assertFalse(runner.thread.is_alive())
        self.assertIn("valve", driver.reads)
        self.assertEqual(runner.snapshot()["state"], "fault")
        self.assertEqual(driver.commands, [])


if __name__ == "__main__":
    unittest.main()
