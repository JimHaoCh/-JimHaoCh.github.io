"""Read-only device evidence. No pairing, project edits, homing or execution."""
from datetime import datetime, timezone
from time import monotonic

import modbus
from desktop import VERSION


class _RecordingPort:
    """Record bytes at the serial boundary, including partial or corrupt replies.

    Only the currently scheduled FC03 request may pass, once. This wrapper is
    private to diagnostics so the normal execution and STOP paths stay untouched.
    """
    def __init__(self, serial):
        self.serial = serial
        self.expected = self.record = None

    def __getattr__(self, name):
        return getattr(self.serial, name)

    @property
    def timeout(self):
        return self.serial.timeout

    @timeout.setter
    def timeout(self, value):
        self.serial.timeout = value

    def write(self, data):
        if self.expected is None or data != self.expected or data[1] != 3:
            raise modbus.ModbusError("Unexpected diagnostic request.")
        self.expected = None
        sent = self.serial.write(data)
        self.record["tx_hex"] = data[:sent].hex(" ").upper() if sent else ""
        return sent

    def read(self, count):
        data = self.serial.read(count)
        if data:
            self.record["rx_hex"] = (self.record["rx_hex"] + " " + data.hex(" ").upper()).strip()
        return data


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def diagnose(device, port, address, baudrate=9600):
    """One explicit comparison. Never retry or infer a usable device from it."""
    if device not in ("pump", "valve"):
        raise ValueError("Unknown device role.")
    recorder = None

    def open_port(**kwargs):
        nonlocal recorder
        recorder = _RecordingPort(modbus._serial_factory(**kwargs))
        return recorder

    # Validate all serial settings before opening the port.
    client = modbus.RTUClient(port, address, baudrate, serial_factory=open_port)
    result = dict(format="microwell-device-diagnostic", version=1, app_version=VERSION,
                  observed_at=_now(), device=device, port=client.port, address=address,
                  baudrate=baudrate, framing="8N1", function=3, frames=[], complete=False,
                  block_type=None, single_type=None, types_agree=None, type_matches_expected=False,
                  reported_address=None, baud_code_raw=None, version_raw=None, error_raw=None,
                  address_matches=False, position=None, error=None, failure=None,
                  hardware_execution_ready=False, physical_state_confirmed=False)
    planned = ((0x001B, 5), (0x001D, 1), (3 if device == "pump" else 1, 2))
    stage = "open"
    try:
        with client:
            stage = "read"
            for register, count in planned:
                entry = dict(register=register, count=count, tx_hex="", rx_hex="",
                             values=None, started_at=_now())
                result["frames"].append(entry)
                recorder.expected = modbus.read_request(address, register, count)
                recorder.record = entry
                start = monotonic()
                try:
                    words = client.read_registers(register, count)
                finally:
                    entry["elapsed_ms"] = round((monotonic()-start)*1000, 2)
                entry["values"] = words
                if register == 0x001B:
                    (result["reported_address"], result["baud_code_raw"], result["block_type"],
                     result["version_raw"], result["error_raw"]) = words
                    result["address_matches"] = words[0] == address
                elif register == 0x001D:
                    value = result["single_type"] = words[0]
                    result["types_agree"] = value == result["block_type"]
                    expected = value >> 8 == 2 if device == "pump" else value == 8
                    result["type_matches_expected"] = expected and result["types_agree"]
                else:
                    result["position"] = words
            stage = "close"
    except modbus.ModbusError as exc:
        # Preserve protocol errors, but don't export system paths or OS user details.
        if isinstance(exc, modbus.DeviceException):
            result["failure"] = "exception"
            result["exception_code"] = exc.code
        elif isinstance(exc, modbus.NoResponse):
            result["failure"] = "timeout"
        elif isinstance(exc, modbus.ProtocolError):
            result["failure"] = "crc" if "CRC" in str(exc) else "protocol"
        else:
            result["failure"] = stage
        result["error"] = (str(exc) if isinstance(exc, (modbus.NoResponse, modbus.ProtocolError,
                                                         modbus.DeviceException)) else
                           f"Serial {stage} failed or was incomplete.")
    else:
        result["complete"] = True
    return result


def position_text(device, position, T):
    if position is None:
        return T("尚未讀取", "Not read")
    current, target = position
    if device == "pump":
        return f"{current} → {target}  " + T("（原始值）", "(raw)")
    def port(n):
        return f"P{n}" if 1 <= n <= 8 else (
            T("復位位置 (0)", "Reset position (0)") if n == 0 else T(f"未知 ({n})", f"Unknown ({n})"))
    if current == target == 0:
        return T("復位位置 (0 → 0)，尚未確認 P1–P8", "Reset position (0 → 0), P1–P8 unconfirmed")
    return f"{port(current)} → {port(target)}"


def _failure_text(result, T):
    texts = {
        "open": T("無法開啟串列埠，請檢查連接或其他程式占用。", "Cannot open port. Check connection or other applications."),
        "read": T("讀取中斷或回覆不完整。", "Transfer interrupted or reply incomplete."),
        "close": T("無法正常關閉串列埠。", "Could not close the port cleanly."),
        "timeout": T("逾時，未收到回覆。", "Timed out with no reply."),
        "crc": T("CRC 校驗未通過，未採用該筆資料。", "CRC failed. Reply discarded."),
        "protocol": T("回覆格式或來源不符。", "Unexpected reply format or source."),
        "exception": T("設備回覆 Modbus 例外碼 ", "Modbus exception ") + f"0x{result.get('exception_code', 0):02X}",
    }
    return texts[result["failure"]]


def describe(r, T):
    """Rows of caption, value and level for the display and clipboard."""
    rows = []
    add = lambda caption, value, level: rows.append((caption, value, level))
    count = sum(frame["values"] is not None for frame in r["frames"])
    status = T("完成", "Complete") if r["complete"] else _failure_text(r, T)
    add(T("通訊", "Communication"), f"{count}/3   {status}", "ok" if r["complete"] else "error")
    actual = r["reported_address"]
    if actual is not None:
        note = T("相符", "Matched") if r["address_matches"] else T("不符", "Mismatch")
        add(T("站號", "Address"), T(f"設定 {r['address']}   回報 {actual}   {note}",
                                f"Set {r['address']}   Reported {actual}   {note}"),
            "ok" if r["address_matches"] else "error")
    def word(n):
        return "—" if n is None else f"{n} (0x{n:04X})"
    block, single = word(r["block_type"]), word(r["single_type"])
    add(T("類型 0x001D", "Type 0x001D"),
        T(f"連續讀取  {block}      單筆讀取  {single}", f"Block  {block}      Single  {single}"), "value")
    expected = T("250 µL 幫浦，高位元組 0x02", "250 µL pump, high byte 0x02") if r["device"] == "pump" else T(
        "八通閥，預期 8", "8-port valve, expected 8")
    if r["types_agree"] is None:
        note = T("資料不足", "Incomplete")
    elif not r["types_agree"]:
        note = T("兩次讀值不同，請匯出診斷", "Readings differ. Export diagnostic")
    elif not r["type_matches_expected"]:
        note = T("兩次相同，與預期類型不符", "Readings agree but do not match the expected type")
    else:
        note = T("兩次均符合預期", "Both readings match")
    add(T("設備識別", "Identity"), f"{expected}   ·   {note}",
        "ok" if r["type_matches_expected"] else "warn" if r["types_agree"] is None else "error")
    code = r["error_raw"]
    add(T("錯誤碼 0x001F", "Error 0x001F"), word(code),
        "ok" if code == 0 else "value" if code is None else "error")
    pos = r["position"]
    valve = r["device"] == "valve"
    valid = pos and pos[0] == pos[1] and (1 <= pos[0] <= 8 if valve else pos[0] == 0)
    add(T("目前 → 目標", "Current → target"), position_text(r["device"], pos, T),
        "value" if valid else "warn")
    return rows
