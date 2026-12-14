"""Console entry point for the installed app. Keep the controller's shutdown path."""
import ctypes
from ctypes import wintypes
import sys

# Also checked by Setup/Uninstall via AppMutex. The handle lives for the
# lifetime of this process, including the controller's shutdown sequence.
MUTEX = "MicrowellFlow.Controller.021"
ERROR_ALREADY_EXISTS = 183


def explain(text):
    print(text, file=sys.stderr, flush=True)
    if "--no-browser" not in sys.argv:
        ctypes.windll.user32.MessageBoxW(None, text, "Microwell Flow", 0x30)


def main():
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateMutexW.argtypes = (wintypes.LPVOID, wintypes.BOOL, wintypes.LPCWSTR)
    kernel.CreateMutexW.restype = wintypes.HANDLE
    ctypes.set_last_error(0)
    handle = kernel.CreateMutexW(None, False, MUTEX)
    err = ctypes.get_last_error()
    if not handle:
        explain(f"無法確認啟動狀態。Could not lock Microwell Flow (Windows {err}).")
        return 1
    if err == ERROR_ALREADY_EXISTS:
        explain("Microwell Flow 已開啟。請查看原啟動視窗中的網址。\n"
                "Microwell Flow is already running. Use the address in its console window.")
        return 2

    kernel.SetConsoleTitleW("Microwell Flow  |  使用中請保留此視窗 · Keep this window open")
    # This isolated interpreter resolves app from the same payload only.
    import app
    print("操作期間請保留此視窗。請先在介面停止執行並確認設備已停止，再按 Ctrl+C 結束服務。", flush=True)
    result = app.main()
    if result:
        explain("無法開啟本機介面，請檢查舊版啟動視窗及連接埠。\n"
                "Could not open the local interface. Check other instances and port availability.")
    return result


if __name__ == "__main__":
    raise SystemExit(main())
