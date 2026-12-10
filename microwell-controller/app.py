"""Local-only Microwell application host, Python 3.10+.

The editor and simulator also work by opening the standalone HTML file.
This host adds serial diagnostics and explicitly started finite-volume workflows.
"""
from __future__ import annotations

import argparse
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import secrets
import sys
import threading
from urllib.parse import urlsplit
import webbrowser

import hardware
import executor

VERSION = "0.1.1"
WEB_ROOT = Path(__file__).resolve().parent / "web"
BODY_LIMIT = 2_097_152
STATIC_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/core.js": ("core.js", "application/javascript; charset=utf-8"),
    "/app.js": ("app.js", "application/javascript; charset=utf-8"),
}


def reject_constant(value):
    raise ValueError(f"JSON 不接受 {value}。")


class LocalServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, port=8765, web_root=WEB_ROOT, hardware_module=hardware, runner=None):
        self.web_root = Path(web_root)
        self.hardware = hardware_module
        self.runner = runner if runner is not None else executor.Runner()
        self.control_lock = threading.RLock()
        self.token = secrets.token_urlsafe(32)
        super().__init__(("127.0.0.1", port), Handler)

    def server_close(self):
        self.runner.shutdown(timeout=5)
        super().server_close()

    @property
    def origin(self):
        return f"http://127.0.0.1:{self.server_port}"


class Handler(BaseHTTPRequestHandler):
    server_version = "Microwell/" + VERSION

    def log_message(self, *_):
        # Names, connection settings and raw device values stay out of HTTP logs.
        pass

    def setup(self):
        super().setup()
        self.connection.settimeout(10)

    def _send(self, status, body, content_type="application/json; charset=utf-8"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False, allow_nan=False).encode("utf-8")
        elif isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(body)

    def _valid_host(self):
        if self.headers.get("Host") != urlsplit(self.server.origin).netloc:
            self._send(403, {"error": "請使用啟動視窗提供的 127.0.0.1 網址。"})
            return False
        return True

    def do_GET(self):
        if not self._valid_host():
            return
        path = urlsplit(self.path).path
        if path == "/api/info":
            self._send(200, {"mode": "local", "version": VERSION, "token": self.server.token,
                             "hardware_execution_ready": True, "hardware_validated": False,
                             "capabilities": ["editor", "simulation", "serial_read", "pump_stop", "hardware_workflow", "pulsed_average"],
                             "message": "本機執行器可用；設備實測與流量校正尚未完成。"})
        elif path == "/api/run-status":
            self._send(200, self.server.runner.snapshot())
        elif path == "/api/ports":
            try:
                ports = self.server.hardware.enumerate_ports()
                normalized = [{**item, "device": item.get("device", item.get("port", ""))} for item in ports]
                self._send(200, {"ports": normalized})
            except (hardware.HardwareError, ValueError) as exc:
                self._send(503, {"ports": [], "error": str(exc)})
        elif path in STATIC_FILES:
            filename, mime = STATIC_FILES[path]
            try:
                body = (self.server.web_root / filename).read_bytes()
            except OSError:
                self._send(404, {"error": "介面檔案缺漏，請完整解壓縮後啟動。"})
                return
            self._send(200, body, mime)
        else:
            self._send(404, {"error": "此功能不存在。"})

    def do_POST(self):
        if not self._valid_host():
            return
        if self.headers.get("Origin") != self.server.origin:
            self._send(403, {"error": "串口操作只能從本機操作介面送出。"})
            return
        token = self.headers.get("X-Microwell-Token", "")
        if not hmac.compare_digest(token.encode("utf-8"), self.server.token.encode("ascii")):
            self._send(403, {"error": "工作階段已失效，請重新整理介面。"})
            return
        path = urlsplit(self.path).path
        if path not in ("/api/probe", "/api/stop", "/api/run", "/api/run-stop"):
            self._send(404, {"error": "此功能不存在；不提供原始暫存器寫入或自動復位。"})
            return
        if self.headers.get_content_type() != "application/json" or self.headers.get("Transfer-Encoding"):
            self._send(415, {"error": "請使用 JSON 請求。"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= BODY_LIMIT:
                self._send(413, {"error": "請求大小不正確。"})
                return
            raw = self.rfile.read(length)
            if len(raw) != length:
                raise ValueError("請求未完整送達。")
            data = json.loads(raw.decode("utf-8"), parse_constant=reject_constant)
            if not isinstance(data, dict):
                raise ValueError("請求必須是 JSON 物件。")
            if path == "/api/run":
                if set(data) != {"project", "acknowledgements"}:
                    raise ValueError("執行請求須包含流程與三項核對。")
                with self.server.control_lock:
                    result = self.server.runner.start(data["project"], data["acknowledgements"])
                self._send(200, result)
                return
            if path == "/api/run-stop":
                if data:
                    raise ValueError("中止請求不接受附加命令。")
                with self.server.control_lock:
                    result = self.server.runner.stop()
                self._send(200, result)
                return
            allowed = {"port", "address", "baudrate", "device"}
            if set(data) - allowed:
                raise ValueError("請求含有未支援欄位。")
            port, address = data.get("port"), data.get("address")
            baudrate = data.get("baudrate", 9600)
            if not isinstance(port, str) or not port.strip() or len(port) > 256 or any(ord(c) < 32 for c in port):
                raise ValueError("請選擇串列埠。")
            if isinstance(address, bool) or not isinstance(address, int) or not 1 <= address <= 247 or address == 127:
                raise ValueError("位址須為 1–247 整數；0 與特殊位址 127 不可使用。")
            if isinstance(baudrate, bool) or not isinstance(baudrate, int) or baudrate not in (1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200):
                raise ValueError("鮑率不正確。")
            with self.server.control_lock:
                running = self.server.runner.snapshot()["state"] in executor.ACTIVE
                if path == "/api/probe":
                    device = data.get("device")
                    if device not in ("pump", "valve"):
                        raise ValueError("請指定幫浦或切換閥。")
                    if running:
                        raise executor.ExecutionError("實機流程進行中；請使用流程狀態，暫停額外串口查詢。")
                    result = self.server.hardware.read_snapshot(port, address, device, baudrate)
                else:
                    if data.get("device", "pump") != "pump":
                        raise ValueError("STOP 僅適用幫浦，手冊未提供閥的停止指令。")
                    if running:
                        status = self.server.runner.stop()
                        result = {**status, "command_acknowledged": False,
                                  "physical_stop_confirmed": False,
                                  "message": "已要求執行器中止；請從實機流程狀態查看 STOP 回覆。"}
                    else:
                        result = self.server.hardware.stop_pump(port, address, baudrate)
            self._send(200, result)
        except executor.ExecutionError as exc:
            self._send(409, {"error": str(exc)})
        except (ValueError, UnicodeError, TypeError) as exc:
            self._send(400, {"error": str(exc)})
        except hardware.HardwareError as exc:
            self._send(503, {"error": str(exc),
                             "command_may_have_executed": bool(exc.command_may_have_executed),
                             "physical_stop_confirmed": False})
        except Exception:
            # Unexpected transport failures must never look like a successful stop.
            self._send(500, {"error": "通訊服務失敗，設備狀態未確認；請查看設備。",
                             "physical_stop_confirmed": False,
                             "command_may_have_executed": path in ("/api/stop", "/api/run", "/api/run-stop")})

    def do_OPTIONS(self):
        self._send(403, {"error": "不接受跨來源串口控制。"})


def main():
    parser = argparse.ArgumentParser(description="Microwell 流程編輯、模擬與本機 RS485 執行")
    parser.add_argument("--port", type=int, default=8765, help="本機介面埠號；0 代表自動選擇")
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    if not 0 <= args.port <= 65535:
        parser.error("port 須介於 0–65535。")
    try:
        server = LocalServer(args.port)
    except OSError as exc:
        print(f"無法啟動本機介面：{exc}\n可改用 python app.py --port 0。", file=sys.stderr)
        return 1
    print(f"Microwell Controller {VERSION}\n開啟：{server.origin}\n低流率使用間歇平均；實機須先核對流路與校正。\n執行中請保持此視窗開啟；按 Ctrl+C 會要求中止。", flush=True)
    if not args.no_browser:
        timer = threading.Timer(0.5, lambda: webbrowser.open(server.origin))
        timer.daemon = True
        timer.start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
