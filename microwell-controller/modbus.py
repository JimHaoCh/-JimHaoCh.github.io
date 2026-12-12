"""Small, strict Modbus RTU transport for the documented HC devices.

There are no write retries, broadcasts, automatic scans or automatic resets.
PySerial is imported only when an actual serial connection is requested.
"""
from __future__ import annotations

import os
import threading
import time
from typing import Callable


class ModbusError(Exception):
    def __init__(self, message: str, *, command_may_have_executed: bool = False):
        super().__init__(message)
        self.command_may_have_executed = command_may_have_executed


class ProtocolError(ModbusError):
    pass


class NoResponse(ModbusError):
    """No reply bytes arrived. Partial replies remain communication errors."""


class DeviceException(ModbusError):
    def __init__(self, code: int):
        super().__init__(f"The device reported Modbus exception 0x{code:02X}.")
        self.code = code


def _integer(value: int, lower: int, upper: int, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not lower <= value <= upper:
        raise ValueError(f"{name} must be an integer from {lower} to {upper}.")
    return value


def validate_address(address: int) -> int:
    _integer(address, 1, 247, "Device address")
    if address == 127:
        raise ValueError("The manufacturer documents broadcast semantics for 0x7F (127). This address is not permitted in this interface.")
    return address


def crc16(data: bytes) -> int:
    crc = 0xFFFF
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = (crc >> 1) ^ (0xA001 if crc & 1 else 0)
    return crc


def frame(payload: bytes) -> bytes:
    """Append the CRC once, low byte first."""
    return payload + crc16(payload).to_bytes(2, "little")


def read_request(address: int, register: int, count: int = 1) -> bytes:
    validate_address(address)
    _integer(register, 0, 65535, "Register")
    _integer(count, 1, 125, "Register count")
    if register + count > 65536:
        raise ValueError("The read range exceeds the register limit.")
    return frame(bytes((address, 3)) + register.to_bytes(2, "big") + count.to_bytes(2, "big"))


def write_request(address: int, register: int, value: int) -> bytes:
    validate_address(address)
    _integer(register, 0, 65535, "Register")
    _integer(value, 0, 65535, "Register value")
    return frame(bytes((address, 6)) + register.to_bytes(2, "big") + value.to_bytes(2, "big"))


def decode_response(request: bytes, response: bytes) -> list[int]:
    if len(request) != 8 or request[1] not in (3, 6):
        raise ValueError("Only FC03 and FC06 requests are supported.")
    if len(response) < 5:
        raise ProtocolError("The response frame is incomplete.")
    if frame(response[:-2]) != response:
        raise ProtocolError("The response CRC is invalid.")
    if response[0] != request[0]:
        raise ProtocolError("The response address does not match the requested device.")
    if response[1] == request[1] | 0x80:
        if len(response) != 5:
            raise ProtocolError("The exception response length is invalid.")
        raise DeviceException(response[2])
    if response[1] != request[1]:
        raise ProtocolError("The response function code does not match.")
    if request[1] == 6:
        if response != request:
            raise ProtocolError("The write response register or value does not match the request.")
        return []
    count = int.from_bytes(request[4:6], "big")
    if response[2] != 2 * count or len(response) != 5 + 2 * count:
        raise ProtocolError("The read response data length does not match the request.")
    return [int.from_bytes(response[i:i+2], "big") for i in range(3, 3+2*count, 2)]


_locks: dict[str, threading.RLock] = {}
_lock_registry = threading.Lock()


def _port_lock(port: str) -> threading.RLock:
    # COM3 / com3 share a lock; POSIX device aliases resolve to the same path.
    key = port.upper() if port.upper().startswith("COM") else os.path.realpath(port)
    with _lock_registry:
        return _locks.setdefault(key, threading.RLock())


def _serial_factory(**kwargs):
    try:
        import serial
    except ImportError as exc:
        raise ModbusError("Serial communication requires pyserial. Install requirements-hardware.txt first.") from exc
    return serial.Serial(**kwargs)


class RTUClient:
    """One serialized session; every transaction has a bounded timeout.

    Opening a session does not write any device register. Session-level locking
    also prevents interleaved messages when pump and valve share one USB adapter.
    A caller must not infer mechanical completion from a valid FC06 echo.
    """
    def __init__(self, port: str, address: int, baudrate: int = 9600,
                 timeout: float = 0.75, serial_factory: Callable | None = None):
        if not isinstance(port, str) or not port.strip() or len(port) > 256:
            raise ValueError("Select a valid serial port.")
        validate_address(address)
        _integer(baudrate, 1200, 115200, "Baud rate")
        if baudrate not in (1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200):
            raise ValueError("This baud rate is not supported.")
        if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not 0.05 <= timeout <= 5:
            raise ValueError("The communication timeout must be between 0.05 and 5 seconds.")
        self.port, self.address, self.baudrate = port.strip(), address, baudrate
        self.timeout = float(timeout)
        self._factory = serial_factory or _serial_factory
        self._lock = _port_lock(self.port)
        self._serial = None
        self._write_attempted = False

    def __enter__(self):
        self._lock.acquire()
        try:
            self._serial = self._factory(port=self.port, baudrate=self.baudrate,
                                         bytesize=8, parity="N", stopbits=1,
                                         timeout=self.timeout, write_timeout=self.timeout)
        except Exception as exc:
            self._lock.release()
            if isinstance(exc, ModbusError):
                raise
            raise ModbusError(f"Could not open {self.port}: {exc}") from exc
        return self

    def __exit__(self, exc_type, exc, traceback):
        close_error = None
        try:
            if self._serial is not None:
                self._serial.close()
        except Exception as error:
            close_error = error
        finally:
            self._serial = None
            self._lock.release()
        # Preserve the original transaction error instead of hiding its
        # command_may_have_executed flag behind a second close failure.
        if close_error is not None and exc_type is None:
            raise ModbusError(f"Could not close the serial port: {close_error}",
                              command_may_have_executed=self._write_attempted) from close_error

    def _read_exact(self, size: int, deadline: float, *, first_bytes: bool = False) -> bytes:
        data = bytearray()
        while len(data) < size:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ModbusError("The device response timed out or its frame is incomplete.")
            self._serial.timeout = remaining
            block = self._serial.read(size - len(data))
            if not block:
                if first_bytes and not data:
                    raise NoResponse("The device response timed out or its frame is incomplete.")
                raise ModbusError("The device response timed out or its frame is incomplete.")
            data.extend(block)
        return bytes(data)

    def exchange(self, request: bytes) -> list[int]:
        if self._serial is None:
            raise ModbusError("The serial port is not open.")
        if len(request) != 8 or request[0] != self.address or request[1] not in (3, 6) or frame(request[:-2]) != request:
            raise ValueError("The RTU request is invalid.")
        is_write = request[1] == 6
        attempted = False
        try:
            # No outstanding request exists in this session. Discard stale bytes
            # rather than assigning a late response to the next transaction.
            self._serial.reset_input_buffer()
            time.sleep(max(0.002, 3.5 * 11 / self.baudrate))
            attempted = True
            self._write_attempted = self._write_attempted or is_write
            sent = self._serial.write(request)
            if sent != len(request):
                raise ModbusError("The serial write was incomplete. The command was not completed or retried.")
            deadline = time.monotonic() + self.timeout
            prefix = self._read_exact(3, deadline, first_bytes=True)
            if prefix[0] != self.address:
                raise ProtocolError("A response from another device was received. Check the addresses and wiring.")
            if prefix[1] == request[1] | 0x80:
                expected = 5
            elif prefix[1] == request[1] == 3:
                if prefix[2] != int.from_bytes(request[4:6], "big") * 2:
                    raise ProtocolError("The response data length does not match.")
                expected = 5 + prefix[2]
            elif prefix[1] == request[1] == 6:
                expected = 8
            else:
                raise ProtocolError("The response function code does not match.")
            response = prefix + self._read_exact(expected-3, deadline)
            if getattr(self._serial, "in_waiting", 0):
                raise ProtocolError("Extra data followed the expected frame. An address conflict may be present.")
            return decode_response(request, response)
        except Exception as exc:
            if isinstance(exc, ModbusError):
                if is_write and attempted and not isinstance(exc, DeviceException):
                    exc.command_may_have_executed = True
                raise
            raise ModbusError(f"Serial transaction failed: {exc}",
                              command_may_have_executed=is_write and attempted) from exc

    def read_registers(self, register: int, count: int = 1) -> list[int]:
        return self.exchange(read_request(self.address, register, count))

    def write_register(self, register: int, value: int) -> None:
        self.exchange(write_request(self.address, register, value))
