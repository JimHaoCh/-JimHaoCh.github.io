# Windows 打包與驗證

## 產物

v0.1.2 使用官方 CPython 3.14.11 embeddable distribution，分別帶入 ARM64、x64、x86 的原生 `python.exe`、DLL 與標準函式庫；`pyserial==3.5` 以純 Python wheel 內容隨包提供。使用者完整解壓 ZIP 後執行 `Start_Microwell.cmd`，即可在預設瀏覽器使用本機介面，無需安裝 Python 或執行 pip。

啟動器使用應用程式預設的 `http://127.0.0.1:8765`，保留穩定網址，讓同一瀏覽器能讀取先前草稿與自訂孔位名稱。更換埠號或瀏覽器會使用不同的草稿保存空間；請以介面的 JSON 匯出保存流程，必要時再匯入。

此選擇是為了讓三個架構的 runtime 來源、相依與雜湊明確。PyInstaller 本身也支援 Windows ARM64，本案沒有將它列為不支援。此版提供可攜 ZIP，未建立安裝程式、單一凍結 EXE 或數位簽章。

Windows ARM64 包建議使用 Windows 11 ARM64；x64 與 x86 runtime 依 CPython 官方 Windows 支援範圍使用 Windows 10 或更新版本。32 位元 x86 包的 CI 使用 x64 Windows 的 WOW64，未驗證實體 32 位元作業系統。作業系統版本、瀏覽器與 USB–RS485 驅動仍需適合目標電腦。安裝包不含轉接器驅動，也不假定任何特定晶片廠商。

## 來源鎖定

`packaging/windows-runtime-lock.json` 固定官方下載 URL、CPython 版本、三種架構的 SHA-256，以及 pyserial wheel 的 SHA-256。建置前必須逐一驗證下載檔；快取損毀或下載檔不符均立即停止。建立 Windows ZIP 時也檢查每個 `.exe`、`.dll`、`.pyd` 的 PE machine，而不只依檔名判斷 CPU 架構。

官方 ARM64 壓縮包另外附有 x64 的 `vcruntime140_1.dll`；此檔保留官方原樣，並在 lock 中獨立固定其檔案雜湊及 machine 值。Python 主程式、Python DLL 與所有 `.pyd` 仍須通過 ARM64 核對，其可執行性再由原生 ARM64 runner 驗證。建置資訊會明確記錄這個上游附檔。

CPython `_pth` 保持隔離，只納入包內標準函式庫、`app/` 和 `vendor/`。不讀使用者的 `PYTHONPATH` 或其他 Python 安裝。既有 CPython 與 pyserial 授權文件完整保留。`BUILD_INFO.json` 記錄建置來源 commit 與上游雜湊，`SHA256SUMS.txt` 涵蓋包內所有檔案，外層 `.zip.sha256` 用來核對下載的 ZIP。

## 本機建置

需要 Python 3.10 或更新版本執行建置腳本；建置器本身只有標準函式庫，不需額外 build requirements。首次建置會從鎖定的官方來源下載 runtime 與 wheel。

```sh
python scripts/build_windows.py --arch arm64
python scripts/build_windows.py --arch x64
python scripts/build_windows.py --arch x86
```

產物放在 `dist/`。建置器可在 Linux 或 Windows 建立 ZIP；在 Linux 建立成功僅代表封裝及靜態架構核對成功，不能宣稱已在 Windows 啟動。

## Windows CI

Repository 根的 `.github/workflows/microwell-build.yml` 使用 `microwell-controller/` 為工作目錄。`microwell-ui-v0.1.2` 候選分支、`microwell-v0.1.2` 發行分支 push 與手動 workflow dispatch 都會執行：

1. Linux 上的全部 Python 與 JavaScript 回歸測試，以及離線 HTML 建置。
2. `windows-11-arm` 上 ARM64 包、`windows-2022` 上 x64 包，以及相同 x64 runner 上的 x86 包。
3. 每個 Windows runner 執行 JavaScript 測試，建立可攜 ZIP，再解壓到含中文、空白及括號的新路徑。
4. 使用包內的 Python 執行原有 Python 測試，檢查實際指標寬度、CPython／pyserial 版本與隔離路徑，透過真正的 `Start_Microwell.cmd --no-browser --port 0` 啟動本機服務。只有 CI 測試指定隨機埠，以避免測試環境的埠號衝突。
5. 讀取首頁、CSS、兩個 JavaScript 檔與 `/api/info`，確認服務可用、版本相符、執行器可用（`hardware_execution_ready: true`）而設備尚未實測（`hardware_validated: false`）。測試不呼叫串口列舉、讀取、STOP 或其他實機操作。

另有獨立 Chromium 工作執行 `scripts/browser_smoke.cjs`，檢查英文工作區與四種畫面寬度，保存真實瀏覽器截圖及 `browser-report.json`。此工作只使用靜態頁面與模擬 API，不連接設備。

CI 上傳三個 ZIP、SHA-256、建置資料與各自 `.smoke.json`。候選分支不發布 release；發行分支只有所有測試（包含 Chromium）成功，且報告中的 ZIP 雜湊與來源 commit 相符，才建立 `microwell-v0.1.2` 預發行。既有同名 tag 若指向其他 commit，工作流會停止發布，避免同一 tag 的原始碼與二進位產物不一致。

GitHub Actions 全部固定為查證過的官方 release commit。Windows ARM64 runner 對此公開 repository 可用。此測試覆蓋本機軟體啟動，並不驗證 USB–RS485 驅動、幫浦流率、劑量、閥動作完成或實際停泵。

## 官方來源

- [CPython 3.14.11 Windows runtime manifest（含下載網址與 SHA-256）](https://www.python.org/ftp/python/3.14.11/windows-3.14.11.json)
- [Python on Windows：embeddable distribution](https://docs.python.org/3.14/using/windows.html#the-embeddable-package)
- [pyserial 3.5 PyPI 檔案與雜湊](https://pypi.org/project/pyserial/3.5/#files)
- [PyInstaller 支援平台](https://github.com/pyinstaller/pyinstaller#requirements-and-tested-platforms)
- [GitHub hosted runner 規格](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)
- [GitHub Windows ARM64 runner 公告](https://github.blog/changelog/2025-04-14-windows-arm64-hosted-runners-now-available-in-public-preview/)
- [checkout v7.0.1](https://github.com/actions/checkout/releases/tag/v7.0.1)、[setup-python v7.1.0](https://github.com/actions/setup-python/releases/tag/v7.1.0)、[setup-node v7.2.0](https://github.com/actions/setup-node/releases/tag/v7.2.0)、[upload-artifact v7.0.2](https://github.com/actions/upload-artifact/releases/tag/v7.0.2)、[download-artifact v8.0.2](https://github.com/actions/download-artifact/releases/tag/v8.0.2)
