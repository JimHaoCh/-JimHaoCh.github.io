import threading
import sys
import types
import unittest
from unittest.mock import patch

import hardware
from modbus import (DeviceException, ModbusError, ProtocolError, RTUClient,
                    crc16, decode_response, frame, read_request, write_request)


class FakeSerial:
    def __init__(self, replies=(), *, chunks=4096, short_write=False):
        self.replies = list(replies)
        self.data = b""
        self.writes = []
        self.closed = False
        self.timeout = 1
        self.chunks = chunks
        self.short_write = short_write

    def reset_input_buffer(self):
        self.data = b""

    def write(self, request):
        self.writes.append(request)
        if self.replies:
            response = self.replies.pop(0)
            self.data = response(request) if callable(response) else response
        return len(request)-1 if self.short_write else len(request)

    def read(self, n):
        n = min(n, self.chunks)
        result, self.data = self.data[:n], self.data[n:]
        return result

    @property
    def in_waiting(self):
        return len(self.data)

    def close(self):
        self.closed = True


def read_reply(address, values):
    return frame(bytes((address, 3, len(values)*2)) +
                 b"".join(value.to_bytes(2, "big") for value in values))


class ModbusTests(unittest.TestCase):
    def test_crc_standard_vector_and_low_byte_order(self):
        self.assertEqual(crc16(b"123456789"), 0x4B37)
        # Original pump manual example, not a generated request allowed by UI.
        self.assertEqual(frame(bytes.fromhex("7F0600070064")).hex(), "7f060007006433fe")

    def test_addresses_fail_before_open(self):
        for address in (0, 127, 248, -1, True, "128", 128.0, float("nan"), float("inf")):
            with self.subTest(address=address), self.assertRaises(ValueError):
                RTUClient("COM5", address)
        self.assertEqual(read_request(128, 0x1B)[0], 128)

    def test_invalid_numeric_settings_rejected(self):
        for value in (9600.0, float("nan"), float("inf"), True, "9600"):
            with self.subTest(baudrate=value), self.assertRaises(ValueError):
                RTUClient("COM5", 128, baudrate=value)
        for value in (float("nan"), float("inf"), True, 0, 6):
            with self.subTest(timeout=value), self.assertRaises(ValueError):
                RTUClient("COM5", 128, timeout=value)
        for value in (1.0, float("nan"), float("inf"), True):
            with self.subTest(register_value=value), self.assertRaises(ValueError):
                write_request(128, 8, value)

    def test_register_range_and_boolean_rejected(self):
        for register, count in ((65535, 2), (0, 0), (0, 126), (True, 1)):
            with self.subTest(register=register, count=count), self.assertRaises(ValueError):
                read_request(128, register, count)

    def test_read_fragmented_bytes(self):
        serial = FakeSerial([read_reply(128, [128, 4, 8, 0x0600, 0])], chunks=1)
        with RTUClient("COM5", 128, serial_factory=lambda **_: serial) as client:
            self.assertEqual(client.read_registers(0x1B, 5), [128, 4, 8, 0x0600, 0])
        self.assertTrue(serial.closed)
        self.assertEqual(len(serial.writes), 1)

    def test_exact_fc06_echo_required(self):
        request = write_request(128, 8, 0)
        self.assertEqual(decode_response(request, request), [])
        for bad in (write_request(128, 8, 1), write_request(129, 8, 0),
                    write_request(128, 7, 0), request + b"\x00"):
            with self.subTest(bad=bad.hex()), self.assertRaises(ProtocolError):
                decode_response(request, bad)

    def test_bad_crc_and_wrong_count_not_accepted(self):
        request = read_request(128, 1)
        for bad in (read_reply(128, [1])[:-1]+b"\x00", read_reply(128, [1, 2])):
            with self.assertRaises(ProtocolError):
                decode_response(request, bad)

    def test_device_exception_keeps_code(self):
        with self.assertRaises(DeviceException) as caught:
            decode_response(read_request(128, 1), frame(bytes((128, 0x83, 2))))
        self.assertEqual(caught.exception.code, 2)

    def test_wrong_function_and_exception_crc_are_rejected(self):
        request = read_request(128, 1)
        with self.assertRaisesRegex(ProtocolError, "function code"):
            decode_response(request, frame(bytes((128, 4, 2, 0, 1))))
        bad = bytearray(frame(bytes((128, 0x83, 2))))
        bad[-1] ^= 1
        with self.assertRaisesRegex(ProtocolError, "CRC"):
            decode_response(request, bytes(bad))

    def test_write_timeout_never_retries_and_marks_uncertain(self):
        serial = FakeSerial()
        with RTUClient("COM5", 128, serial_factory=lambda **_: serial) as client:
            with self.assertRaises(ModbusError) as caught:
                client.write_register(8, 0)
        self.assertEqual(len(serial.writes), 1)
        self.assertTrue(caught.exception.command_may_have_executed)

    def test_partial_write_never_completed_or_repeated(self):
        serial = FakeSerial(short_write=True)
        with RTUClient("COM5", 128, serial_factory=lambda **_: serial) as client:
            with self.assertRaises(ModbusError) as caught:
                client.write_register(8, 0)
        self.assertEqual(len(serial.writes), 1)
        self.assertTrue(caught.exception.command_may_have_executed)

    def test_extra_bytes_rejected_as_possible_bus_collision(self):
        serial = FakeSerial([read_reply(128, [1])+b"\x80"])
        with RTUClient("COM5", 128, serial_factory=lambda **_: serial) as client:
            with self.assertRaisesRegex(ProtocolError, "Extra data"):
                client.read_registers(1)

    def test_wrong_address_rejected_before_accepting_reply(self):
        serial = FakeSerial([read_reply(129, [1])])
        with RTUClient("COM5", 128, serial_factory=lambda **_: serial) as client:
            with self.assertRaisesRegex(ProtocolError, "another device"):
                client.read_registers(1)

    def test_same_port_sessions_are_serialized(self):
        first = RTUClient("COM5", 128, serial_factory=lambda **_: FakeSerial())
        second = RTUClient("com5", 129, serial_factory=lambda **_: FakeSerial())
        entered = threading.Event()
        attempted = threading.Event()

        def open_other():
            attempted.set()
            with second:
                entered.set()

        with first:
            worker = threading.Thread(target=open_other)
            worker.start()
            self.assertTrue(attempted.wait(0.5))
            self.assertFalse(entered.wait(0.02))
        worker.join(1)
        self.assertTrue(entered.is_set())
        self.assertFalse(worker.is_alive())

    def test_open_failure_releases_bus_lock(self):
        def broken(**_):
            raise OSError("unplugged")
        with self.assertRaises(ModbusError):
            with RTUClient("COM5", 128, serial_factory=broken):
                pass
        with RTUClient("COM5", 128, serial_factory=lambda **_: FakeSerial()):
            pass

    def test_close_failure_does_not_hide_unknown_stop_outcome(self):
        class BrokenClose(FakeSerial):
            def close(self):
                raise OSError("unplugged while closing")
        serial = BrokenClose()
        with self.assertRaises(ModbusError) as caught:
            with RTUClient("COM5", 128, serial_factory=lambda **_: serial) as client:
                client.write_register(8, 0)
        self.assertTrue(caught.exception.command_may_have_executed)
        self.assertIn("timed out", str(caught.exception))
        # The same bus remains available for a later user-requested operation.
        with RTUClient("COM5", 128, serial_factory=lambda **_: FakeSerial()):
            pass


class HardwareTests(unittest.TestCase):
    @staticmethod
    def client_factory(serial):
        return lambda port, address, baudrate: RTUClient(
            port, address, baudrate, serial_factory=lambda **_: serial)

    def test_port_enumeration_failure_has_expected_error_type(self):
        tools_module = types.ModuleType("serial.tools")
        def fail():
            raise OSError("device list unavailable")
        tools_module.list_ports = types.SimpleNamespace(comports=fail)
        with patch.dict(sys.modules, {"serial.tools": tools_module}):
            with self.assertRaisesRegex(hardware.HardwareError, "Could not enumerate serial ports"):
                hardware.enumerate_ports()

    def test_valve_snapshot_is_read_only_and_not_execution_ready(self):
        serial = FakeSerial([read_reply(128, [128, 4, 8, 0x0600, 0]),
                             read_reply(128, [7, 7])])
        with patch("hardware.RTUClient", self.client_factory(serial)):
            result = hardware.read_snapshot("COM5", 128, "valve")
        self.assertTrue(all(request[1] == 3 for request in serial.writes))
        self.assertTrue(result["type_matches_expected"])
        self.assertFalse(result["physical_state_confirmed"])
        self.assertFalse(result["hardware_execution_ready"])
        self.assertEqual(result["values"]["current_port_raw"], 7)

    def test_pump_snapshot_preserves_uninterpreted_status(self):
        serial = FakeSerial([read_reply(129, [129, 4, 0x0200, 0x0600, 2]),
                             read_reply(129, [120, 0]), read_reply(129, [1, 0xFFFF])])
        with patch("hardware.RTUClient", self.client_factory(serial)):
            result = hardware.read_snapshot("COM6", 129, "pump")
        self.assertTrue(all(request[1] == 3 for request in serial.writes))
        self.assertEqual(result["values"]["motion_state_raw"], 0xFFFF)
        self.assertEqual(result["values"]["error_raw"], 2)
        self.assertTrue(result["type_matches_expected"])
        self.assertTrue(any("nonzero" in item for item in result["warnings"]))
        self.assertFalse(result["physical_state_confirmed"])

    def test_stop_only_acknowledges_never_homes_or_resumes(self):
        serial = FakeSerial([read_reply(129, [129, 4, 0x0200]), lambda request: request])
        with patch("hardware.RTUClient", self.client_factory(serial)):
            result = hardware.stop_pump("COM6", 129)
        self.assertEqual(serial.writes, [read_request(129, 0x1B, 3), write_request(129, 8, 0)])
        self.assertTrue(result["command_acknowledged"])
        self.assertFalse(result["physical_stop_confirmed"])

    def test_lost_stop_ack_is_uncertain_and_not_retried(self):
        serial = FakeSerial([read_reply(129, [129, 4, 0x0200])])
        with patch("hardware.RTUClient", self.client_factory(serial)):
            with self.assertRaises(hardware.HardwareError) as caught:
                hardware.stop_pump("COM6", 129)
        self.assertEqual(serial.writes, [read_request(129, 0x1B, 3), write_request(129, 8, 0)])
        self.assertTrue(caught.exception.command_may_have_executed)
        self.assertTrue(serial.closed)

    def test_stop_wrong_device_type_is_not_written(self):
        serial = FakeSerial([read_reply(128, [128, 4, 8])])
        with patch("hardware.RTUClient", self.client_factory(serial)):
            with self.assertRaisesRegex(hardware.HardwareError, "type does not match") as caught:
                hardware.stop_pump("COM5", 128)
        self.assertFalse(caught.exception.command_may_have_executed)
        self.assertEqual(serial.writes, [read_request(128, 0x1B, 3)])

    def test_stop_identity_timeout_never_writes(self):
        serial = FakeSerial()
        with patch("hardware.RTUClient", self.client_factory(serial)):
            with self.assertRaises(hardware.HardwareError) as caught:
                hardware.stop_pump("COM5", 128)
        self.assertFalse(caught.exception.command_may_have_executed)
        self.assertEqual(serial.writes, [read_request(128, 0x1B, 3)])

    def test_stop_address_mismatch_never_writes(self):
        serial = FakeSerial([read_reply(129, [128, 4, 0x0200])])
        with patch("hardware.RTUClient", self.client_factory(serial)):
            with self.assertRaisesRegex(hardware.HardwareError, "address does not match"):
                hardware.stop_pump("COM6", 129)
        self.assertEqual(serial.writes, [read_request(129, 0x1B, 3)])

    def test_unknown_device_rejected_before_open(self):
        with self.assertRaises(ValueError):
            hardware.read_snapshot("COM5", 128, "other")


if __name__ == "__main__":
    unittest.main()
