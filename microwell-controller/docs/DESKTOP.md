# Microwell Flow Desktop v0.3.3

## 繁體中文

**本版尚未以實體幫浦與閥完成驗證。** 初次使用請先模擬。啟動程式或開啟流程只會載入資料，實機執行另需核對與確認。

### v0.3.3 唯讀診斷

1. 確認設備已停止，結束舊版。以原 Windows 帳戶安裝新版，開啟「設備設定」。核對接線方式、COM、站號與鮑率。若修改欄位，先按「套用設定」。不必先完成 USB 配對。
2. 按指定設備那一列的「唯讀比對」。本次只對該埠與站號發出 Modbus RTU 功能碼 03，依序讀取 0x001B–0x001F、單筆 0x001D、目前與目標位置。通訊異常即停止，不會重試、掃描、復位或寫入。原「讀取」保留快速查詢功能。
3. 比對「連續讀取」與「單筆讀取」。若兩次不同或與預期類型不符，請勿啟動。切換閥讀值 0 代表復位位置，不能據此認定任何工作孔位已就緒。請保留站號及設備類型，交由原廠核對韌體定義。
4. 在下一次查詢或離開本頁前，按「匯出診斷」儲存本次 JSON，或按「複製摘要」。匯出包含所選串列設定、UTC 時間、各次交易耗時、實際送出與已讀取的位元組、通訊失敗資訊與原始數值。未取得的資料留空。只記錄本次查詢，沒有工作流程或病人資料欄位。讀值不能用來確認實際停止、流量或流路。診斷不變更配對或執行權限。

### v0.3.2 更新

- 排氣結果頁可返回排氣設定或編輯主流程。孔位提醒會隨晶片入口設定更新。實機核對頁顯示直接排廢量與可用空間，已知不足會停用啟動鍵。未填的存量仍需人工確認，晶片流出量另計。
- 編輯頁比對最近一次完整模擬的草稿、接線模式與軟體版本。變更流程後請重新模擬。復原和重做會一併還原接線及連線設定。高速模擬若可能略過脈衝，畫面改列序號與總數。
- 工作區同目錄保留上一份有效的 `workspace.backup.json`。主檔損壞且有有效備份時會保存損壞副本並還原，請重新核對資料。匯出時選擇應用程式資料夾以外的位置。
- 「實機驗收」依紀錄時間排序。摘要 CSV 另列 UTC 起訖時間。核對封存檔前請勿將歷史摘要當成原始紀錄。

### 互動圖示與動畫

- 從 v0.3.0–v0.3.2 更新時請先結束原版。使用同一個 Windows 帳戶安裝，原工作區格式保持相容。
- 「執行監看」的箭頭僅示意指令方向。實機顯示依據柱塞與閥位回讀，沒有量測流量或氣泡。缺少回讀、回讀間隔超過 1.5 秒或指令孔位與回讀不同時，隱藏移動箭頭。這是顯示規則，不能據此判斷實際停機。
- 指向閥孔看名稱，點選後可釘選說明。再點一次取消。按「關閉動畫」會保留方向指示。以上操作均不會切閥、暫停或停止設備。
- 在「管路設定」點 A、B、C 管段可選取對應的管長欄位。時間軸可預覽起訖時間，拖曳時顯示插入位置，按 Esc 可取消拖曳。

### 從 v0.2.1 移轉

1. 用原本的瀏覽器與網址開啟舊版，確認草稿後按「匯出 JSON」。保留原檔。桌面版不會自動讀取瀏覽器資料。
2. 每份流程只包含當下套用的管路與設備設定。若要保留多組管路配置或自訂範本，請逐組套用、另存不同檔名，再到桌面版分別開啟並存為配置或範本。
3. 確認設備停止後，關閉舊版。若有舊版啟動視窗，請在該視窗按 Ctrl+C 結束。兩版可並存安裝，同一時間只開一版。
4. 執行 `Microwell_Flow_Desktop_v0.3.3_Setup.exe`。安裝程式會依 Windows 選擇 x64、ARM64 或 x86，安裝至目前帳戶。從開始功能表選 **Microwell Flow Desktop**。程式會開啟獨立視窗，右上角可切換語言。
5. 若桌面版已有草稿，先按「匯出」備份。按「開啟」選取流程 JSON（格式 v1 或 v2，單檔上限 16 MiB）。確認後會取代目前草稿與連線設定。到「設備設定」重新核對接線模式、兩個 COM 埠與 USB 配對。接線模式另存於本機。

另用「開啟」可匯入舊版瀏覽器紀錄、已結束的模擬紀錄及人工驗收 JSON。這些紀錄不會取代流程或解除中斷鎖定。匯入的實機摘要仍需核對本機封存檔。CSV 與實機封存 JSON 不能當作流程載入。

### 模擬、儲存與關閉

- 預設從「流程編輯」開始。按「模擬流程」，或到「執行監看」按「開始模擬」。確認上方顯示「模擬中」。模擬不傳送設備指令。若出現人工確認點，確認後才會繼續。
- 套用變更後，草稿與偏好設定存於 `%LOCALAPPDATA%\MicrowellFlow\Desktop\workspace.json`。「實驗歷史」保留最近 30 筆桌面摘要，每筆最多 1,000 個事件。若需要最近一次模擬的流程快照，請在下次模擬或關閉前匯出「模擬 JSON」。
- 兩版共用 `%LOCALAPPDATA%\MicrowellFlow\runs` 內的實機封存檔與上層資料夾的中斷標記。若顯示「待中斷核對」，請到「設備設定」核對，勿刪除標記。分享匯出檔前請檢查人員及設備識別資訊。
- 關閉視窗會結束模擬。實機執行時，按 F12 或關閉視窗會要求停止。請核對回覆與設備實際狀態，再次關閉視窗。軟體停止指令無法取代實體緊急停止。若仍在通訊，請等操作完成。

## English

### Read-only diagnostics in v0.3.3

1. Verify the instruments have stopped, close the earlier version and install under the same Windows account. In device settings, check wiring, COM, address and baud rate. Apply edits first. Prior USB pairing is optional for this check.
2. Choose **Compare reads** for one device. The app sends Modbus RTU FC03 only to that endpoint. It reads 0x001B–0x001F, then 0x001D separately, then the current and target positions. It stops on communication failure without retrying, scanning, homing or writing. The existing **Read** action remains available.
3. Compare Block and Single. Do not start if they disagree or the expected type differs. Ask the manufacturer to verify the firmware definition. Valve position 0 indicates reset, with no working port confirmed.
4. Select **Export diagnostic** or **Copy summary** before the next query or leaving the page. The JSON contains the selected serial settings, UTC times, elapsed milliseconds, bytes sent and read, communication failures and raw values for this query only. Missing readings are null. These observations do not verify a physical stop, flow or routing. They do not change pairing or authorize a run.

### Changes in v0.3.2

- Priming results link to priming settings and the protocol editor. Reminders follow inlet assignments. Hardware review lists direct waste and free space. A known shortage disables Start. Verify unknown balances and chip effluent manually.
- The editor checks the last completed simulation against the draft, wiring and app version. Undo and redo restore wiring with connection settings. Fast playback shows pulse counts when it may skip phases.
- The previous valid workspace is kept in `workspace.backup.json`. If the primary file is damaged, recovery preserves the damaged copy and restores a valid backup when available. Recheck the restored settings. Export outside the application data directory.
- Device test results follow record time. Summary CSV includes UTC start and end times. Verify archived runs separately from history summaries.

Close v0.3.0–v0.3.2 before installing under the same Windows account to keep your workspace. Hover over a valve port for details or click to pin the label. Hide motion retains static direction arrows. Neither action affects the instrument. Arrows illustrate command direction only. They disappear on a mismatch or if either readback is missing or older than 1.5 seconds. This display rule cannot establish flow, air or a physical stop. Click a tubing segment to focus the corresponding length field. Drag timeline steps to reorder or press Esc to cancel.

**This build has not been verified with a physical pump and valve.** Start with a simulation. Launching the program or opening a workflow loads data only. Hardware runs require a separate review and confirmation.

### Moving from v0.2.1

1. In the original browser at the original address, check the draft and select **Export JSON**. Keep a backup. Desktop does not read browser storage automatically.
2. A workflow contains the active tubing and device settings. To transfer several profiles or custom templates, apply each one, export it under a distinct filename, then open and save each profile or template in Desktop.
3. Verify that the equipment has stopped and close the old version. If its launcher console is open, press Ctrl+C there. Both versions can stay installed. Run only one at a time.
4. Run `Microwell_Flow_Desktop_v0.3.3_Setup.exe`. Setup selects x64, ARM64 or x86 for Windows and installs for the current account. Launch **Microwell Flow Desktop** from Start. The standalone window has a language switch at the top right.
5. Select **Export** to back up any existing desktop draft. Select **Open** and choose the workflow JSON (v1 or v2, up to 16 MiB). Confirming replaces the draft and connection settings. In **Devices**, recheck the wiring mode, both COM ports and USB pairing. Wiring mode is a separate local preference.

**Open** also accepts legacy browser history, finished simulation logs and manual device test records in JSON. These imports leave the workflow and recovery lock unchanged. Check imported hardware summaries against the local archives. CSV and hardware archive JSON files cannot be loaded as workflows.

### Simulating, saving and closing

- The default page is **Protocol**. Select **Simulate** there or on **Monitor**. The header shows **Simulation**. Simulation sends no device commands and waits at manual checkpoints until confirmed.
- Applied edits and preferences are stored in `%LOCALAPPDATA%\MicrowellFlow\Desktop\workspace.json`. **History** keeps the latest 30 desktop summaries with up to 1,000 events each. To retain the latest simulation's workflow snapshot, export **Simulation JSON** before another simulation or closing the window.
- Both versions share hardware archives in `%LOCALAPPDATA%\MicrowellFlow\runs` and the interruption marker in its parent directory. If **Recovery required** appears, review the interruption in **Devices**. Leave the marker intact. Review operator and device identifiers before sharing exports.
- Closing the window ends a simulation. During a hardware run, F12 or closing the window requests a stop. Check the reply and the physical equipment before closing again. Software STOP cannot replace a physical emergency stop. Wait for pending communications to finish.
