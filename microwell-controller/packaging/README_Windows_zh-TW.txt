Microwell Controller v0.1.4 — Windows 可攜版

啟動
1. 先將整個 ZIP 解壓縮。不要在 ZIP 預覽視窗中直接執行。
2. 雙擊 Start_Microwell.cmd，雙語介面會在預設瀏覽器開啟，右上角可切換繁中／English。
3. 使用期間保留啟動視窗。按 Ctrl+C 關閉本機服務。
4. 若瀏覽器未自動開啟，複製啟動視窗中 http://127.0.0.1:埠號 網址。

預設網址固定為 http://127.0.0.1:8765，讓同一瀏覽器能讀取先前草稿
與自訂孔位名稱。更換埠號或瀏覽器會使用不同的草稿保存空間；
請用介面的 JSON 匯出保存流程，必要時再匯入。

本包內含對應 CPU 架構的 CPython 和 pyserial，免安裝 Python、pip。
ARM64、x64、x86 為三個不同的包，請依 Windows 的「系統類型」選擇。
x86 為 32 位元程式；CI 於 64 位元 Windows 的 WOW64 環境執行，
未代表已測過所有舊式 32 位元 Windows。CPython 的 Windows 支援範圍
請見 app/docs/WINDOWS_PACKAGING.md。此包沒有內建 USB–RS485 轉接器驅動。

介面分為 Protocol（編輯）、Setup（設定）與 Run（監看）；孔名可保留中文。
新介面沿用既有草稿、JSON 格式、孔位及參數；未確認的停止狀態跨頁保留。

同一 Hub 上的兩支 USB–RS485 轉接器請選獨立接線。確認實際站號與鮑率後，
在設備設定按「配對兩個 USB 轉接器」。只有兩個 USB 串列埠時可將兩欄留白，
有其他設備時請指定兩個不同 COM。更換插孔後請重新配對。
中斷後先人工確認停機、流路與歸零，再按「重新核對並解除鎖定」。
若運轉中曾斷電，請先確認排液去向並依原廠要求復位。復原不會自動續跑。
執行事件存於 %LOCALAPPDATA%\MicrowellFlow\runs。

目前提供流程編輯、容量與流率檢查、平均低流率脈衝模擬、腳本匯入匯出，
以及使用者明確啟動後的實機流程執行、串口診斷與幫浦停止。
執行器可用，設備實測與流量校正尚未完成。
開啟介面不會自動連接或啟動幫浦；開始前需完成介面的操作核對。

低於 60 µL/min 的流率採反覆啟停估算平均值，瞬間流率並非恆定；
低流率可能不穩定，需在實機校正後評估。單一步驟內仍不可自動補液。

預設孔位：1 晶片；2–6 試劑 1–5；7 Wash buffer；8 廢液。
孔位名稱可在介面中自訂。Wash 至廢液只清洗幫浦與閥路徑，
不會清洗通往晶片的管線；晶片入口置換需另行計算。

Microwell_Controller_v0.1.4.html 為離線編輯／模擬版。
需要串口診斷時請使用 Start_Microwell.cmd 啟動本機介面。

BUILD_INFO.json 記錄版本、架構、來源 commit 及上游 runtime 雜湊。
SHA256SUMS.txt 列出包內檔案雜湊。授權文件隨 runtime 及 vendor 保留。

詳細操作與限制：app/README_zh-TW.md、app/docs/HARDWARE.md。
