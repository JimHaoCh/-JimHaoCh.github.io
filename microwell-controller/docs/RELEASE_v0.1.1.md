# Microwell Controller v0.1.1

本版加入低於 60 µL/min 的反覆啟停平均流率規劃與模擬，介面提醒「低於 60 µL/min 的速度可能不穩定」。脈衝期間有停流，顯示的設定值為平均流率，實際瞬間流率與定量需經硬體校正。

預設孔位改為：1 晶片，2–6 試劑 1–5，7 Wash buffer，8 廢液。各孔位名稱仍可自訂。

## Windows 可攜版

下載與系統類型相符的 ZIP，完整解壓後執行 `Start_Microwell.cmd`。每包均內含相應架構的 CPython 與 pyserial，無需另外安裝 Python。USB–RS485 轉接器仍使用其原廠 Windows 驅動。

| 下載名稱尾碼 | 使用環境 | CI 執行環境 |
| --- | --- | --- |
| `Windows_arm64.zip` | Windows ARM64 | 原生 Windows 11 ARM64 |
| `Windows_x64.zip` | Intel／AMD 64 位元 Windows | Windows Server 2022 x64 |
| `Windows_x86.zip` | 32 位元 Windows 程式環境 | Windows Server 2022 x64 上的 WOW64 |

此預發行只會在 Python／JavaScript 測試、三種架構的可攜執行環境與啟動器 HTTP 測試均通過後建立。各包的 `.smoke.json` 記錄實際測試環境、結果與 ZIP 雜湊；`.zip.sha256` 可核對下載完整性。x86 的 CI 結果不代表已驗證所有舊式 32 位元 Windows。

## 功能範圍

提供流程編輯、容量／流率驗證、時間軸模擬、JSON 匯入匯出，以及使用者明確啟動後的實機流程執行、USB–RS485 診斷與幫浦停止。**執行器可用，設備實測與流量校正尚未完成**。開啟介面不會自動連接或啟動幫浦；開始前需完成介面的操作核對。Windows CI 沒有連接幫浦或閥，不能取代實際流率、劑量、切閥和斷線測試。

`Microwell_Controller_v0.1.1.html` 可直接開啟作為離線編輯／模擬介面；串口診斷需以可攜包的本機服務啟動。
