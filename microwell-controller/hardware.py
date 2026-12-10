"""Read-only commissioning plus an explicit, single pump STOP command.

Finite-volume workflow execution lives in executor.py. Read-only diagnostics
do not establish calibrated flow or physical completion on their own.
"""
from __future__ import annotations

from datetime import datetime, timezone

from modbus import ModbusError, RTUClient

HardwareError = ModbusError

PUMP_MODEL = "HC-ZS-2-250-A-P2-1-4-R"
VALVE_MODEL = "HC-JYF-X1-1.6-8-4-R"


def enumerate_ports() -> list[dict]:
    try:
        from serial.tools import list_ports
    except ImportError as exc:
        raise HardwareError("實體通訊需要 pyserial；請先安裝 requirements-hardware.txt。") from exc
    try:
        return [{"port": item.device, "description": item.description,
                 "hardware_id": item.hwid} for item in list_ports.comports()]
    except Exception as exc:
        raise HardwareError(f"無法列出串列埠：{exc}") from exc


def read_snapshot(port: str, address: int, device: str, baudrate: int = 9600) -> dict:
    """Read only. Never change address/baud, home, select a port, or start motion."""
    if device not in ("pump", "valve"):
        raise ValueError("device 須為 pump 或 valve。")
    with RTUClient(port, address, baudrate) as client:
        identity = client.read_registers(0x001B, 5)
        if device == "pump":
            positions = client.read_registers(0x0003, 2)
            speed_state = client.read_registers(0x0007, 2)
            values = dict(zip(("current_position_raw", "target_position_raw"), positions))
            values.update(dict(zip(("speed_raw", "motion_state_raw"), speed_state)))
            pairs = [(0x0003, positions[0]), (0x0004, positions[1]),
                     (0x0007, speed_state[0]), (0x0008, speed_state[1])]
        else:
            positions = client.read_registers(0x0001, 2)
            values = dict(zip(("current_port_raw", "target_port_raw"), positions))
            pairs = [(0x0001, positions[0]), (0x0002, positions[1])]
    values.update(dict(zip(("reported_address", "baud_code_raw", "type_raw",
                            "version_raw", "error_raw"), identity)))
    pairs.extend(zip(range(0x001B, 0x0020), identity))
    warnings = ["查詢成功不代表流路、停止狀態或低流率已通過實機驗證。"]
    if identity[0] != address:
        warnings.append("回讀位址與指定值不同；請分別連接設備核對。")
    type_matches = (identity[2] >> 8 == 2) if device == "pump" else (identity[2] == 8)
    if not type_matches:
        warnings.append("回讀類型與附件的 250 µL 幫浦／八通閥編碼不符，需核對韌體版本。")
    if identity[4] != 0:
        warnings.append("錯誤暫存器非零，請保留原始碼供原廠判讀；不自動復位。")
    if device == "pump":
        warnings.append("速度與運動狀態保留原始值；未證實小數速度倍率或完成旗標。")
    else:
        warnings.append("目前孔位等於目標孔位仍不單獨視為機械停止確認。")
    return {"device": device, "port": port, "address": address, "baudrate": baudrate,
            "observed_at": datetime.now(timezone.utc).isoformat(), "values": values,
            "registers": {f"0x{register:04X}": value for register, value in pairs},
            "address_matches": identity[0] == address, "type_matches_expected": type_matches,
            "physical_state_confirmed": False, "hardware_execution_ready": False,
            "warnings": warnings}


def stop_pump(port: str, address: int, baudrate: int = 9600) -> dict:
    """Identify this 250 µL pump, then send FC06 0008=0000 once.

    This only addresses the pump. The valve manual supplies no independent stop
    command. A disconnected bus cannot guarantee delivery of this command.
    """
    with RTUClient(port, address, baudrate) as client:
        identity = client.read_registers(0x001B, 3)
        if identity[0] != address:
            raise HardwareError("回讀位址不符；未送出 STOP，請核對幫浦的串列埠與位址。")
        if identity[2] >> 8 != 2:
            raise HardwareError("回讀類型不符合 250 µL 幫浦；未送出 STOP，避免對閥或其他機型寫入。")
        client.write_register(0x0008, 0)
    return {"device": "pump", "port": port, "address": address,
            "command": "STOP", "command_acknowledged": True,
            "physical_stop_confirmed": False,
            "message": "已收到 STOP 指令回覆；尚未確認實體停止，請查看幫浦與流路。",
            "observed_at": datetime.now(timezone.utc).isoformat()}
