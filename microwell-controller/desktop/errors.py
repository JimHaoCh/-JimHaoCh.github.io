"""Translate known diagnostics for display only. Preserve the original logs."""
import re


_ZH = {
    "Choose a location outside the application data folder.": "請選擇 MicrowellFlow 資料夾以外的匯出位置。",
    "Specify a serial port for both devices.": "請分別指定幫浦與切換閥的 COM 埠。",
    "Select the current RS485 wiring arrangement first.": "請先選擇目前的 RS485 接線方式。",
    "Select two different serial ports for the USB adapters.": "請為兩個 USB 轉接器選擇不同的 COM 埠。",
    "A shared bus requires the same serial port and baud rate, with different device addresses.":
        "共用匯流排時，請選用相同的 COM 埠及鮑率，並設定不同的設備站號。",
    "Pump and valve on a shared bus must use different addresses and the same baud rate.":
        "共用匯流排時，幫浦與切換閥須使用不同站號及相同鮑率。",
    "Select a valid serial port.": "請選擇有效的 COM 埠。",
    "This baud rate is not supported.": "不支援此鮑率。",
    "Check the pump and valve addresses and baud rates.": "請核對幫浦與切換閥的站號和鮑率。",
    "The manufacturer documents broadcast semantics for 0x7F (127). This address is not permitted in this interface.":
        "原廠將 0x7F (127) 定為廣播站號，此介面禁止使用。",
    "Address 127 is reserved.": "站號 127 為保留站號。",
    "A selected serial port is missing or duplicated. Refresh the port list.": "選取的 COM 埠不存在或重複，請重新整理清單。",
    "USB pairing does not match the two device configurations.": "USB 配對紀錄與兩台設備的設定不符。",
    "USB pairing failed. Check the two adapters, device addresses and baud rates.": "USB 配對失敗，請核對兩個轉接器、設備站號和鮑率。",
    "USB pairing changed. Pair the adapters again before starting.": "USB 配對已變更，請重新配對後再啟動。",
    "Unexpected device identity or device error. Check each device separately.": "配對未完成，請到「設備設定」分別按「唯讀比對」查看站號、類型與錯誤碼。",
    "valve address or type mismatch. Check the USB adapters.": "切換閥站號或類型不符，請到「設備設定」按切換閥的「唯讀比對」。",
    "pump address or type mismatch. Check the USB adapters.": "幫浦站號或類型不符，請到「設備設定」按幫浦的「唯讀比對」。",
    "The device response timed out or its frame is incomplete.": "設備回應逾時或回傳資料不完整。",
    "The serial port is not open.": "尚未開啟 COM 埠。",
    "The serial write was incomplete. The command was not completed or retried.": "序列埠寫入不完整，指令未完成，系統未重試。",
    "The serial adapter is being used by another run.": "另一個流程正在使用此轉接器。",
    "A hardware run is already active.": "已有實機流程執行中。",
    "The run archive is unavailable.": "無法存取執行紀錄。",
    "The recovery record could not be updated. Check local storage.": "無法更新復原紀錄，請檢查本機儲存空間。",
    "Confirm physical stop, routing and zero position before recovery.": "復原前請確認設備已實際停止、流路正確且幫浦已歸零。",
    "No interrupted run requires recovery.": "沒有需要復原的中斷流程。",
    "The interrupted run has changed. Refresh hardware status before recovery.": "中斷流程已變更，請先更新設備狀態再復原。",
    "Pair both USB adapters again before recovery.": "復原前請重新配對兩個 USB 轉接器。",
    "Connections changed. Verify both devices before unlocking.": "連線設定已變更，解鎖前請重新核對兩台設備。",
    "Recovery is required before starting another run.": "請先完成復原，再啟動新流程。",
    "Both current and target pump positions must be 0 µL before starting. Complete fluid-path preparation and zeroing first.":
        "啟動前，幫浦目前位置和目標位置均須為 0 µL。請先完成流路準備及幫浦歸零。",
    "The initial valve position has not been confirmed.": "起始閥位尚未確認。目前與目標須相同且位於 P1–P8，復位位置 0 不符合此條件。",
    "The checkpoint is no longer waiting. Refresh hardware status.": "此確認點已失效，請更新設備狀態。",
    "The valve position changed or could not be verified. Further actions were cancelled.": "閥位已變更或無法核對，已取消後續動作。",
    "The pump position changed while waiting. Further actions were cancelled.": "等待期間幫浦位置發生變化，已取消後續動作。",
    "Unexpected pump target or direction. Volume updates were suspended.": "幫浦目標位置或方向異常，已暫停更新體積。",
    "Pump position does not match the expected position. The next move was not started.": "幫浦位置與預期不符，未啟動下一個動作。",
    "The priming step has missing or unexpected fields.": "分段排氣步驟有缺漏或額外欄位。",
    "Use a reagent or wash source at P2–P7 and waste at P8 for priming.": "分段排氣須從 P2–P7 的試劑孔或清洗液孔吸入，由 P8 排出廢液。",
    "Priming stroke must be a positive whole number of µL within usable capacity.": "每段排氣量須為正整數 µL，且不得超過可用容量。",
    "Priming total must be a positive whole number of µL within 100 strokes.": "排氣總量須為正整數 µL，且可在 100 段內完成。",
    "Priming rate must be 60 or 120 µL/min.": "排氣流量須為 60 或 120 µL/min。",
    "Run priming separately from the protocol.": "請在流程外單獨執行分段排氣。",
    "Run priming separately.": "請單獨執行分段排氣。",
    "Invalid step. Run priming separately.": "步驟無效，請單獨執行分段排氣。",
    "Confirm the priming route, pump zero position and waste outlet before starting.": "啟動前請核對排氣流路、幫浦零位和廢液出口。",
    "Confirm all three conditions: port routing and outlets, zero position and line priming, and pulsed delivery with line displacement.":
        "請確認三項條件，包括孔位與出口、幫浦零位與管路預充，以及脈衝輸送與管路置換量。",
    "Tubing settings must include a port length map for P1–P8.": "管路設定須包含 P1–P8 的管長對照表。",
    "Tubing diameter overrides must use physical ports P1–P8.": "個別管路內徑僅可設定於 P1–P8。",
    "Tubing volume is outside the supported numeric range.": "管路體積超出可計算範圍。",
    "Tubing inner diameter must be a positive number in mm.": "管路內徑須大於 0 mm。",
    "Tubing lengths must be nonnegative numbers in cm or blank.": "管長須為非負數，單位為 cm，也可留白。",
    "Invalid inventory settings.": "餘量設定無效。",
    "Invalid experiment details.": "實驗資料格式無效。",
    "Invalid calibration record.": "校正紀錄格式無效。",
    "Enter a protocol name (1–120 characters).": "請輸入流程名稱（1–120 字元）。",
    "Enter an instruction (1–120 characters).": "請輸入操作說明（1–120 字元）。",
    "This protocol format is not supported.": "不支援此流程格式。",
    "Unsupported Microwell protocol format.": "不支援此 Microwell 流程格式。",
    "Protocol exceeds 2 MiB.": "流程檔超過 2 MiB。",
    "Expected JSON up to 2 MiB.": "請提供不超過 2 MiB 的 JSON 檔。",
    "Duplicate JSON field.": "JSON 欄位重複。",
    "Invalid protocol JSON.": "流程檔的 JSON 格式無效。",
    "Invalid JSON value or non-finite number.": "JSON 內容無效或含非有限數值。",
    "A protocol must contain 1–500 steps.": "流程須包含 1–500 個步驟。",
    "Include between 1 and 500 steps.": "請加入 1 至 500 個步驟。",
    "The protocol expands to more than 10,000 actions.": "流程展開後超過 10,000 個動作。",
    "The expanded protocol contains too many actions.": "流程展開後的動作數過多。",
    "Specify all 8 ports.": "請完整設定 8 個孔位。",
    "All eight physical ports are required.": "請完整設定 8 個實體孔位。",
    "Invalid port role.": "孔位用途無效。",
    "Every active port must have a unique name.": "使用中的孔位須有名稱，且不能重複。",
    "Enter usable capacity in µL.": "請輸入幫浦可用容量（µL）。",
    "Enter a positive volume (µL).": "體積須大於 0 µL。",
    "Rate must be positive (µL/min).": "流量須大於 0 µL/min。",
    "Target volume plus line displacement exceeds usable capacity. Refilling within a step is not supported.":
        "目標體積加上管路置換量超出可用容量，同一步驟內無法重新吸液。",
    "Conditioning volume and count must both be zero or both positive.": "預潤洗體積及次數須同時為零，或同時大於零。",
    "Reagent conditioning volume and cycles must both be zero, or both be greater than zero.": "試劑預潤洗體積及次數須同時為零，或同時大於零。",
}

_FIELDS = {
    "Usable capacity": "可用容量", "Port": "孔位", "Port ID": "孔位編號",
    "sourcePort": "試劑孔", "chipPort": "晶片孔", "washPort": "清洗液孔", "wastePort": "廢液孔",
    "pump address": "幫浦站號", "valve address": "切換閥站號",
    "Target volume": "目標體積", "Volume (µL)": "體積（µL）", "Line displacement": "管路置換量",
    "Displacement (µL)": "置換量（µL）", "Pulse volume": "單次脈衝體積", "Pulse (µL)": "單次脈衝體積（µL）",
    "Average flow rate": "平均流量", "Average rate (µL/min)": "平均流量（µL/min）", "Rate": "流量",
    "Continuous delivery rate": "連續輸送流量", "Aspiration rate": "吸入流量",
    "Reagent conditioning volume": "預潤洗體積", "Conditioning volume (µL)": "預潤洗體積（µL）",
    "Reagent conditioning cycles": "預潤洗次數", "Conditioning cycles": "預潤洗次數",
    "Wash volume": "清洗體積", "Wash cycles": "清洗次數", "Wash discharge rate": "清洗排出流量",
    "Wash aspiration rate": "清洗吸入流量", "Wait duration in seconds": "等待時間（秒）", "Wait duration (s)": "等待時間（s）",
}

for field, label in _FIELDS.items():
    _ZH[field + " must be a finite number."] = label + "須為有限數值。"
    _ZH[field + " is outside the allowed range."] = label + "超出允許範圍。"
    _ZH[field + " must be a whole number. Hardware volume registers use whole µL; values are not rounded automatically."] = (
        label + "須為整數。實機體積暫存器以整數 µL 計量，程式不會自動四捨五入。")
    _ZH[field + " must be 60 or 120 µL/min in this hardware release."] = label + "在此版實機須為 60 或 120 µL/min。"

_PATTERNS = (
    (r"Insufficient waste capacity at (P[1-8])\.", r"\1 廢液容器的剩餘容量不足。"),
    (r"Insufficient usable volume at (P[1-8])\.", r"\1 的可用液量不足。"),
    (r"The role of (P[1-8]) does not match this step\.", r"\1 的用途與此步驟不符。"),
    (r"Duplicate active port name at (P[1-8])\.", r"\1 與其他使用中的孔位名稱重複。"),
    (r"Invalid name or duplicate port (P[1-8])\.", r"\1 名稱無效或孔位重複。"),
    (r"Required volume exceeds usable capacity \(([0-9.eE+-]+) µL\)\.", r"所需體積超出可用容量（\1 µL）。"),
    (r"Step (\d+) has an invalid or duplicate ID\.", r"步驟 \1 的 ID 無效或重複。"),
)


def message(lang, error):
    """Keep unknown diagnostics verbatim, including device-specific details."""
    raw = str(error)
    if lang != "zh":
        return raw
    step = re.fullmatch(r"Step (\d+) · (.+)", raw)
    text = step[2] if step else raw
    zh = _ZH.get(text)
    if zh is None:
        for pattern, replacement in _PATTERNS:
            match = re.fullmatch(pattern, text)
            if match:
                zh = match.expand(replacement)
                break
    device = re.fullmatch(r"(pump|valve) error register: (0x[0-9A-Fa-f]{4})\.", text)
    if device:
        zh = ("幫浦" if device[1] == "pump" else "切換閥") + "錯誤暫存器代碼 " + device[2] + "。"
    role = re.fullmatch(r"(P[1-8]) must have the (reagent|wash|waste|chip) role\.", text)
    if role:
        name = {"reagent": "試劑", "wash": "清洗液", "waste": "廢液", "chip": "晶片"}[role[2]]
        zh = f"{role[1]} 須設為{name}孔。"
    if zh is None:
        return raw
    return f"步驟 {step[1]} · {zh}" if step else zh
