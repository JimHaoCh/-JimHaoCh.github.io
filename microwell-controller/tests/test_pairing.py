"""Pairing tests exercise RTU frames on simulated serial ports only."""
from copy import deepcopy
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import hardware
from modbus import ModbusError, NoResponse, RTUClient, frame, read_request


def identity(kind, address=128, error=0):
    words = (address, 4, kind, 0x0600, error)
    return frame(bytes((address, 3, 10)) + b"".join(n.to_bytes(2, "big") for n in words))


class PairingTests(unittest.TestCase):
    def setUp(self):
        self.ports = ["COM5", "COM6"]
        self.devices = [
            {"port": "COM5", "vid": 1027, "pid": 24577, "serial_number": "V",
             "location": "1-1", "hardware_id": "USB A"},
            {"port": "COM6", "vid": 1027, "pid": 24577, "serial_number": "P",
             "location": "1-2", "hardware_id": "USB B"},
            {"port": "COM7", "hardware_id": "unrelated"},
        ]
        self.pump = {"port": "COM5", "address": 128, "baudrate": 9600}
        self.valve = {"port": "COM6", "address": 128, "baudrate": 9600}
        self.replies = {
            ("COM5", 128, 9600): identity(8),
            ("COM6", 128, 9600): identity(0x0201),
        }
        self.requests = []
        factory = patch("modbus._serial_factory", side_effect=self.open_fake_port)
        self.factory = factory.start()
        self.addCleanup(factory.stop)

    def open_fake_port(self, port, baudrate, **kwargs):
        serial = Mock(in_waiting=0)
        data = bytearray()

        def write(request):
            key = (port, request[0], baudrate)
            self.requests.append((key, request))
            data.extend(self.replies.get(key, b""))
            return len(request)

        def read(size):
            block = data[:size]
            del data[:size]
            return bytes(block)

        serial.write.side_effect = write
        serial.read.side_effect = read
        return serial

    def pair(self):
        with patch("hardware.enumerate_ports", return_value=self.devices):
            return hardware.pair_adapters(self.pump, self.valve, self.ports)

    def test_usb_enumeration_handles_optional_fields(self):
        items = [SimpleNamespace(device="COM1", description="RS232", hwid="n/a"),
                 SimpleNamespace(device="COM2", description="USB", hwid="id",
                                 vid=10, pid=17, serial_number="ABC", location="1-3")]
        tools = SimpleNamespace(list_ports=SimpleNamespace(comports=lambda: items))
        with patch.dict(sys.modules, {"serial.tools": tools}):
            legacy, usb = hardware.enumerate_ports()
        self.assertIsNone(legacy["serial_number"])
        self.assertEqual(usb, {"port": "COM2", "description": "USB", "hardware_id": "id",
                               "vid": 10, "pid": 17, "serial_number": "ABC", "location": "1-3"})

    def test_reversed_com_ports_same_station_read_only(self):
        self.ports = [" com5 ", "com6"]
        pairing = self.pair()
        self.assertEqual(pairing["pump"], {**self.devices[1], "address": 128, "baudrate": 9600})
        self.assertEqual(pairing["valve"], {**self.devices[0], "address": 128, "baudrate": 9600})
        self.assertEqual(self.requests, [(key, read_request(128, 0x001B, 5)) for key in self.replies])

    def test_only_configured_endpoint_pairs_are_probed(self):
        self.pump.update(address=17, baudrate=19200)
        self.replies = {("COM5", 128, 9600): identity(8),
                        ("COM6", 17, 19200): identity(0x0200, address=17)}
        pairing = self.pair()
        self.assertEqual(pairing["pump"]["baudrate"], 19200)
        self.assertEqual(pairing["valve"]["baudrate"], 9600)
        self.assertCountEqual(self.requests, [
            ((port, address, baud), read_request(address, 0x001B, 5))
            for port in self.ports for address, baud in ((17, 19200), (128, 9600))
        ])

    def test_no_serial_or_cloned_serial_does_not_choose_the_role(self):
        for serial in (None, "clone"):
            for adapter in self.devices[:2]:
                adapter["serial_number"] = serial
            self.assertEqual(self.pair()["pump"]["port"], "COM6")

    def test_reject_unavailable_or_duplicate_ports_without_opening(self):
        for ports in (None, [], ["COM5"], ["COM5", "com5 "], ["COM5", 7],
                      ["COM5", "COM9"], ["COM5", "COM6", "COM7"]):
            self.ports = ports
            with self.subTest(ports=ports), self.assertRaises((ValueError, ModbusError)):
                self.pair()
        self.ports = ["COM5", "COM6"]
        self.devices.append(dict(self.devices[1]))
        with self.assertRaisesRegex(ModbusError, "missing or duplicated"):
            self.pair()
        self.factory.assert_not_called()

    def test_invalid_second_endpoint_never_touches_first(self):
        for key, value in (("address", 127), ("address", 0), ("baudrate", 8888)):
            self.valve = {"address": 128, "baudrate": 9600, key: value}
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                self.pair()
        self.factory.assert_not_called()

    def test_ambiguous_duplicate_role_missing_or_invalid_response_fails_closed(self):
        for response in (identity(8), b"", identity(0x0100), identity(0x0200, error=1),
                         identity(0x0200, address=17), identity(0x0200)[:-1] + b"\x00"):
            self.replies["COM6", 128, 9600] = response
            with self.subTest(response=response), self.assertRaises(ModbusError):
                self.pair()
        self.pump["address"] = 17
        self.replies["COM5", 17, 9600] = identity(0x0200, 17)
        with self.assertRaisesRegex(ModbusError, "USB pairing failed"):
            self.pair()

    def test_no_response_is_distinct_from_partial_frame_or_transport_error(self):
        for data in (b"", b"\x80", b"\x80\x03\x0a", identity(8)[:-1]):
            self.replies["COM5", 128, 9600] = data
            with self.subTest(data=data), self.assertRaises(ModbusError) as caught:
                with RTUClient("COM5", 128) as client:
                    client.read_registers(0x001B, 5)
            self.assertEqual(isinstance(caught.exception, NoResponse), not data)
        self.pump["address"] = 17
        self.replies["COM5", 17, 9600] = b"\x11"
        with self.assertRaisesRegex(ModbusError, "incomplete"):
            self.pair()
        self.assertEqual(self.requests[-1][0], ("COM5", 17, 9600))

    def test_unplug_or_swap_during_pairing(self):
        changed = deepcopy(self.devices)
        changed[0]["serial_number"] = "new"
        with patch("hardware.enumerate_ports", side_effect=[self.devices, changed]):
            with self.assertRaisesRegex(ModbusError, "pairing changed"):
                hardware.pair_adapters(self.pump, self.valve, self.ports)

    def test_live_usb_and_device_settings_must_match_saved_binding(self):
        pairing = self.pair()
        config = {"pump": dict(self.pump, port="COM6"), "valve": dict(self.valve, port="COM5"),
                  "usbPairing": pairing}
        with patch("hardware.enumerate_ports", return_value=self.devices):
            hardware.verify_pairing(config)
            for key, value in (("address", 17), ("baudrate", 19200), ("port", "COM7")):
                changed = deepcopy(config)
                changed["pump"][key] = value
                with self.subTest(key=key), self.assertRaises(ModbusError):
                    hardware.verify_pairing(changed)
            for key in ("serial_number", "vid", "pid", "location", "hardware_id"):
                with patch.dict(self.devices[0], {key: None}):
                    with self.subTest(key=key), self.assertRaises(ModbusError):
                        hardware.verify_pairing(config)
            self.devices.pop(1)
            with self.assertRaisesRegex(ModbusError, "missing or duplicated"):
                hardware.verify_pairing(config)
        self.assertEqual(len(self.requests), 2)

    def test_legacy_connection_requires_no_pairing_metadata(self):
        with patch("hardware.enumerate_ports") as enumerate_ports:
            hardware.verify_pairing({"pump": self.pump, "valve": self.valve})
            enumerate_ports.assert_not_called()
            with self.assertRaises(ModbusError):
                hardware.verify_pairing({"usbPairing": None})


if __name__ == "__main__":
    unittest.main()
