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
import re
import secrets
import sys
import threading
from urllib.parse import urlsplit
import webbrowser

import hardware
import executor
from run_record import state_directory

VERSION = "0.2.1"
WEB_ROOT = Path(__file__).resolve().parent / "web"
BODY_LIMIT = 2_097_152
STATIC_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/i18n.js": ("i18n.js", "application/javascript; charset=utf-8"),
    "/core.js": ("core.js", "application/javascript; charset=utf-8"),
    "/archive.js": ("archive.js", "application/javascript; charset=utf-8"),
    "/flowmap.js": ("flowmap.js", "application/javascript; charset=utf-8"),
    "/templates.js": ("templates.js", "application/javascript; charset=utf-8"),
    "/prime.js": ("prime.js", "application/javascript; charset=utf-8"),
    "/calibration.js": ("calibration.js", "application/javascript; charset=utf-8"),
    "/inventory.js": ("inventory.js", "application/javascript; charset=utf-8"),
    "/liquids.js": ("liquids.js", "application/javascript; charset=utf-8"),
    "/acceptance.js": ("acceptance.js", "application/javascript; charset=utf-8"),
    "/tubeprofiles.js": ("tubeprofiles.js", "application/javascript; charset=utf-8"),
    "/tubing.js": ("tubing.js", "application/javascript; charset=utf-8"),
    "/dashboard.js": ("dashboard.js", "application/javascript; charset=utf-8"),
    "/app.js": ("app.js", "application/javascript; charset=utf-8"),
}


def reject_constant(value):
    raise ValueError(f"JSON does not accept {value}.")


def start_id(data):
    if "startId" not in data:
        return None  # Older clients do not attach a request ID.
    value = data["startId"]
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{16,80}", value):
        raise ValueError("Invalid start ID.")
    return value


class LocalServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, port=8765, web_root=WEB_ROOT, hardware_module=hardware, runner=None):
        self.web_root = Path(web_root)
        self.hardware = hardware_module
        self.runner = runner if runner is not None else executor.Runner(storage=state_directory(), app_version=VERSION)
        self.control_lock = threading.RLock()
        self.token = secrets.token_urlsafe(32)
        # Retain both consumed and cancelled IDs for this launcher session.
        # A delayed POST must never become valid again after another run.
        self.used_start_ids: set[str] = set()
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
            self._send(403, {"error": "Use the 127.0.0.1 URL shown in the launcher window."})
            return False
        return True

    def do_GET(self):
        if not self._valid_host():
            return
        path = urlsplit(self.path).path
        if path == "/api/info":
            self._send(200, {"mode": "local", "version": VERSION, "token": self.server.token,
                             "hardware_execution_ready": True, "hardware_validated": False,
                             "capabilities": ["editor", "simulation", "serial_read", "pump_stop", "hardware_workflow",
                                              "pulsed_average", "usb_pairing", "recovery", "dual_monitor", "segmented_priming",
                                              "manual_checkpoint", "run_archive", "inventory_guard", "start_interlock", "segment_diameters"],
                             "message": "The local execution service is available. Hardware testing and flow calibration have not been completed."})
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
                self._send(404, {"error": "Interface files are missing. Extract the complete package before starting."})
                return
            self._send(200, body, mime)
        else:
            self._send(404, {"error": "This endpoint does not exist."})

    def do_POST(self):
        if not self._valid_host():
            return
        if self.headers.get("Origin") != self.server.origin:
            self._send(403, {"error": "Serial operations must originate from the local interface."})
            return
        token = self.headers.get("X-Microwell-Token", "")
        if not hmac.compare_digest(token.encode("utf-8"), self.server.token.encode("ascii")):
            self._send(403, {"error": "The session has expired. Refresh the interface."})
            return
        path = urlsplit(self.path).path
        if path not in ("/api/probe", "/api/stop", "/api/run", "/api/run-stop", "/api/pair", "/api/recover",
                        "/api/run-confirm", "/api/run-archive"):
            self._send(404, {"error": "This endpoint does not exist. Raw register writes and automatic resets are not available."})
            return
        if self.headers.get_content_type() != "application/json" or self.headers.get("Transfer-Encoding"):
            self._send(415, {"error": "Use a JSON request."})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= BODY_LIMIT:
                self._send(413, {"error": "The request size is invalid."})
                return
            raw = self.rfile.read(length)
            if len(raw) != length:
                raise ValueError("The request was not received in full.")
            data = json.loads(raw.decode("utf-8"), parse_constant=reject_constant)
            if not isinstance(data, dict):
                raise ValueError("The request must be a JSON object.")
            if path == "/api/run":
                if set(data) - {"wiring", "startId"} != {"project", "acknowledgements"}:
                    raise ValueError("A run request must include the protocol and all three acknowledgements.")
                request_id = start_id(data)
                with self.server.control_lock:
                    if request_id is not None:
                        if request_id in self.server.used_start_ids:
                            raise executor.ExecutionError("This start request was already used or cancelled. Refresh hardware status.")
                        self.server.used_start_ids.add(request_id)
                    if "wiring" in data:
                        if not isinstance(data["project"], dict) or data["wiring"] not in ("isolated", "shared"):
                            raise ValueError("Select the current RS485 wiring arrangement first.")
                        executor.validate_connection(data["project"].get("hardware"), data["wiring"])
                    result = self.server.runner.start(data["project"], data["acknowledgements"])
                self._send(200, result)
                return
            if path == "/api/run-confirm":
                if (set(data) != {"runId", "stepId"} or any(not isinstance(v, str) or not v.strip()
                                                          for v in data.values())):
                    raise ValueError("Invalid checkpoint request.")
                with self.server.control_lock:
                    result = self.server.runner.confirm(data["runId"], data["stepId"])
                self._send(200, result)
                return
            if path == "/api/run-archive":
                if set(data) != {"runId"}:
                    raise ValueError("Invalid run ID.")
                # Never block emergency STOP on disk or on a slow HTTP download.
                self._send(200, self.server.runner.archive(data["runId"]))
                return
            if path == "/api/pair":
                if set(data) != {"pump", "valve", "ports"}:
                    raise ValueError("Select two different serial ports for the USB adapters.")
                with self.server.control_lock:
                    if self.server.runner.snapshot()["state"] in executor.ACTIVE:
                        raise executor.ExecutionError("A hardware run is already active.")
                    result = self.server.hardware.pair_adapters(data["pump"], data["valve"], data["ports"])
                self._send(200, result)
                return
            if path == "/api/recover":
                required = {"pump", "valve", "wiring", "confirmed", "runId"}
                if (set(data) - {"usbPairing", "connectionConfirmed"} != required
                        or data["wiring"] not in ("shared", "isolated")
                        or not isinstance(data.get("connectionConfirmed", False), bool)):
                    raise ValueError("Confirm physical stop, routing and zero position before recovery.")
                run_id = data["runId"]
                if run_id is not None and (not isinstance(run_id, str) or not run_id.strip()):
                    raise ValueError("Invalid run ID.")
                config = {k: data[k] for k in ("pump", "valve", "usbPairing") if k in data}
                confirmation = {"connection_confirmed": True} if data.get("connectionConfirmed") is True else {}
                with self.server.control_lock:
                    if self.server.runner.snapshot().get("runId") != run_id:
                        raise executor.ExecutionError("The interrupted run has changed. Refresh hardware status before recovery.")
                    result = self.server.runner.recover(config, data["wiring"], data["confirmed"], **confirmation)
                self._send(200, result)
                return
            if path == "/api/run-stop":
                if set(data) - {"startId"}:
                    raise ValueError("A stop request does not accept additional commands.")
                request_id = start_id(data)
                with self.server.control_lock:
                    if request_id is not None:
                        # This request may arrive before the matching start.
                        self.server.used_start_ids.add(request_id)
                    result = self.server.runner.stop()
                self._send(200, result)
                return
            allowed = {"port", "address", "baudrate", "device"}
            if path == "/api/stop":
                allowed.add("usbPairing")
                if "usbPairing" in data and not isinstance(data["usbPairing"], dict):
                    raise ValueError("Invalid USB pairing.")
            if set(data) - allowed:
                raise ValueError("The request contains unsupported fields.")
            port, address = data.get("port"), data.get("address")
            baudrate = data.get("baudrate", 9600)
            if not isinstance(port, str) or not port.strip() or len(port) > 256 or any(ord(c) < 32 for c in port):
                raise ValueError("Select a serial port.")
            if isinstance(address, bool) or not isinstance(address, int) or not 1 <= address <= 247 or address == 127:
                raise ValueError("The address must be an integer from 1 to 247. Addresses 0 and 127 are not permitted.")
            if isinstance(baudrate, bool) or not isinstance(baudrate, int) or baudrate not in (1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200):
                raise ValueError("The baud rate is invalid.")
            with self.server.control_lock:
                running = self.server.runner.snapshot()["state"] in executor.ACTIVE
                if path == "/api/probe":
                    device = data.get("device")
                    if device not in ("pump", "valve"):
                        raise ValueError("Specify the pump or valve.")
                    if running:
                        raise executor.ExecutionError("A hardware run is active. Use run status; additional serial queries are unavailable.")
                    result = self.server.hardware.read_snapshot(port, address, device, baudrate)
                else:
                    if data.get("device", "pump") != "pump":
                        raise ValueError("STOP applies only to the pump. The valve manual does not provide a stop command.")
                    if running:
                        status = self.server.runner.stop()
                        result = {**status, "command_acknowledged": False,
                                  "physical_stop_confirmed": False,
                                  "message": "Stop requested. Check hardware run status for the STOP acknowledgement."}
                    elif "usbPairing" in data:
                        result = self.server.hardware.stop_pump(port, address, baudrate, usb_pairing=data["usbPairing"])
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
            self._send(500, {"error": "The communication service failed. Device status is unknown; check the devices.",
                             "physical_stop_confirmed": False,
                             "command_may_have_executed": path in ("/api/stop", "/api/run", "/api/run-stop", "/api/run-confirm")})

    def do_OPTIONS(self):
        self._send(403, {"error": "Cross-origin serial control is not permitted."})


def main():
    parser = argparse.ArgumentParser(description="Microwell protocol editor, simulator, and local RS485 execution")
    parser.add_argument("--port", type=int, default=8765, help="Local interface port; use 0 to select an available port")
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    if not 0 <= args.port <= 65535:
        parser.error("port must be between 0 and 65535.")
    try:
        server = LocalServer(args.port)
    except OSError as exc:
        print(f"Could not start the local interface: {exc}\nTry python app.py --port 0.", file=sys.stderr)
        return 1
    print(f"Microwell Controller {VERSION}\nOpen: {server.origin}\nBelow 60 µL/min, delivery is pulsed and may be unstable. Verify tubing and calibration before hardware use.\nKeep this window open during a run. Press Ctrl+C to request a stop.", flush=True)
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
