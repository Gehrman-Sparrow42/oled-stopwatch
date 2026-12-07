import datetime
import http.server
import json
import os
import pathlib
import shutil
import socketserver
import sys
import threading
import urllib.parse
import webbrowser

PORT = 24810
DIRECTORY = os.path.dirname(os.path.abspath(__file__))
DEFAULT_DATA_FILE = os.path.join(DIRECTORY, "data", "chrono-state.json")
MAX_BODY_BYTES = 20 * 1024 * 1024
MAX_AUTO_BACKUPS = 25


def _detect_os() -> str | None:
    if sys.platform.startswith("win"):
        return "windows"
    if sys.platform.startswith("linux"):
        return "linux"
    if sys.platform == "darwin":
        return "macos"
    return None


class ConflictError(Exception):
    def __init__(self, current_revision: str):
        super().__init__("Shared state was modified by another session.")
        self.current_revision = current_revision


class StateStore:
    """Thread-safe atomic JSON store with rolling backups for CHRONO FOCUS."""

    def __init__(self, path: str | os.PathLike[str], max_backups: int = MAX_AUTO_BACKUPS):
        self.path = pathlib.Path(path)
        self.backup_dir = self.path.parent / "backups"
        self.max_backups = max_backups
        self._lock = threading.Lock()

    def _read_existing_unlocked(self) -> dict | None:
        if not self.path.exists():
            return None
        raw = self.path.read_text(encoding="utf-8")
        doc = json.loads(raw)
        if not isinstance(doc, dict) or doc.get("version") != 1:
            raise ValueError("Shared state file has an unsupported format.")
        return doc

    def has_data(self) -> bool:
        with self._lock:
            try:
                doc = self._read_existing_unlocked()
            except (OSError, ValueError):
                return False
            return bool(doc and isinstance(doc.get("data"), dict))

    def read(self) -> dict:
        with self._lock:
            doc = self._read_existing_unlocked()
            if doc is None:
                return {
                    "version": 1,
                    "empty": True,
                    "updatedAt": None,
                    "data": None,
                    "draft": None,
                    "preRestore": None,
                }
            return {
                "version": 1,
                "empty": doc.get("data") is None,
                "updatedAt": doc.get("updatedAt"),
                "data": doc.get("data"),
                "draft": doc.get("draft"),
                "preRestore": doc.get("preRestore"),
            }

    @staticmethod
    def _validate_data(data: object) -> dict:
        if not isinstance(data, dict) or data.get("version") != 2:
            raise ValueError("Invalid study data document.")
        if not isinstance(data.get("revision"), str) or not data["revision"]:
            raise ValueError("Study data is missing a valid revision.")
        for key in ("subjects", "entries", "sessions", "imports"):
            if not isinstance(data.get(key), list):
                raise ValueError(f"Study data has invalid {key}.")
        if not isinstance(data.get("notes"), dict):
            raise ValueError("Study data has invalid notes.")
        return data

    @staticmethod
    def _validate_draft(draft: object) -> dict | None:
        if draft is None:
            return None
        if not isinstance(draft, dict) or draft.get("version") != 2:
            raise ValueError("Invalid study draft document.")
        if not isinstance(draft.get("id"), str) or not draft["id"]:
            raise ValueError("Study draft is missing a valid id.")
        return draft

    def _create_rolling_backup_unlocked(self) -> None:
        if not self.path.exists():
            return
        self.backup_dir.mkdir(parents=True, exist_ok=True)
        stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d-%H%M%S-%f")
        backup_path = self.backup_dir / f"auto-{stamp}.json"
        shutil.copy2(self.path, backup_path)
        auto_backups = sorted(self.backup_dir.glob("auto-*.json"))
        excess = len(auto_backups) - self.max_backups
        if excess > 0:
            for old in auto_backups[:excess]:
                try:
                    old.unlink()
                except OSError:
                    pass

    def _atomic_write_unlocked(self, doc: dict) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps(doc, ensure_ascii=False, indent=2) + "\n"
        tmp_path = self.path.parent / f".{self.path.name}.{os.getpid()}.{threading.get_ident()}.tmp"
        try:
            with open(tmp_path, "w", encoding="utf-8") as handle:
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp_path, self.path)
        except Exception:
            try:
                if tmp_path.exists():
                    tmp_path.unlink()
            except OSError:
                pass
            raise

    def write(self, payload: object) -> dict:
        if not isinstance(payload, dict):
            raise ValueError("Request body must be a JSON object.")
        mode = payload.get("mode", "commit")
        if mode not in ("commit", "draft"):
            raise ValueError("Unsupported save mode.")

        with self._lock:
            existing = self._read_existing_unlocked()
            existing_data = existing.get("data") if existing else None
            existing_draft = existing.get("draft") if existing else None
            existing_pre = existing.get("preRestore") if existing else None

            expected_rev = payload.get("expectedDataRevision")
            if mode == "commit":
                if (
                    expected_rev is not None
                    and isinstance(existing_data, dict)
                    and existing_data.get("revision") != expected_rev
                ):
                    raise ConflictError(str(existing_data.get("revision", "")))
                next_data = self._validate_data(payload.get("data"))
                next_draft = (
                    self._validate_draft(payload["draft"])
                    if "draft" in payload
                    else existing_draft
                )
                next_pre = (
                    payload["preRestore"]
                    if "preRestore" in payload
                    else existing_pre
                )
                if next_pre is not None and not isinstance(next_pre, (str, dict)):
                    raise ValueError("Invalid pre-restore snapshot.")
                # Only back up committed study changes, never 5-second draft ticks.
                self._create_rolling_backup_unlocked()
            else:
                if "data" in payload and payload["data"] is not None:
                    next_data = self._validate_data(payload["data"])
                elif isinstance(existing_data, dict):
                    next_data = existing_data
                else:
                    raise ValueError("Cannot save draft before study data is initialized.")
                if "draft" not in payload:
                    raise ValueError("Draft payload is required for draft mode.")
                next_draft = self._validate_draft(payload["draft"])
                next_pre = existing_pre

            updated_at = (
                datetime.datetime.now(datetime.timezone.utc)
                .isoformat()
                .replace("+00:00", "Z")
            )
            doc = {
                "version": 1,
                "updatedAt": updated_at,
                "data": next_data,
                "draft": next_draft,
                "preRestore": next_pre,
            }
            self._atomic_write_unlocked(doc)
            return {
                "ok": True,
                "updatedAt": updated_at,
                "dataRevision": next_data.get("revision"),
                "draftRevision": next_draft.get("revision") if isinstance(next_draft, dict) else None,
            }


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=DIRECTORY, **kwargs)

    def log_message(self, format, *args):
        # Quiet down standard HTTP logs for a cleaner terminal
        pass

    @property
    def state_store(self) -> StateStore:
        return self.server.state_store  # type: ignore[attr-defined]

    def _allowed_origins(self) -> set[str]:
        port = self.server.server_address[1]
        return {
            f"http://127.0.0.1:{port}",
            f"http://localhost:{port}",
        }

    def _is_same_origin(self) -> bool:
        origin = self.headers.get("Origin")
        if not origin:
            return True
        return origin in self._allowed_origins()

    def _send_json(self, status: int, body: dict, extra_headers: dict[str, str] | None = None) -> None:
        encoded = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.send_header("Cache-Control", "no-store")
        if extra_headers:
            for key, value in extra_headers.items():
                self.send_header(key, value)
        self.end_headers()
        self.wfile.write(encoded)

    def _is_protected_static_path(self, route: str) -> bool:
        parts = [part for part in route.split("/") if part]
        return bool(parts and parts[0].lower() in ("data", ".git", "__pycache__"))

    def end_headers(self) -> None:
        # Ensure browser always picks up updated JS/CSS/HTML instead of stale cache.
        if self.command == "GET" and not urllib.parse.urlsplit(self.path).path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def do_OPTIONS(self) -> None:
        route = urllib.parse.urlsplit(self.path).path
        origin = self.headers.get("Origin")
        if route == "/api/health" and origin == "null":
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", "null")
            self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
            self.send_header("Vary", "Origin")
            self.end_headers()
            return
        self.send_response(405)
        self.end_headers()

    def do_GET(self) -> None:
        route = urllib.parse.urlsplit(self.path).path
        if route == "/api/health":
            headers = {}
            # Allow file:// bookmarks to probe whether the local sync server is up,
            # without exposing health to arbitrary internet origins.
            if self.headers.get("Origin") == "null":
                headers["Access-Control-Allow-Origin"] = "null"
                headers["Vary"] = "Origin"
            self._send_json(
                200,
                {
                    "ok": True,
                    "storage": "file",
                    "hasData": self.state_store.has_data(),
                    "os": _detect_os(),
                },
                extra_headers=headers,
            )
            return

        if route == "/api/state":
            if not self._is_same_origin():
                self._send_json(403, {"error": "Cross-origin access is not allowed."})
                return
            try:
                state = self.state_store.read()
                state["os"] = _detect_os()
                self._send_json(200, state)
            except (OSError, ValueError) as exc:
                self._send_json(500, {"error": f"Could not read shared state: {exc}"})
            return

        if self._is_protected_static_path(route):
            self.send_error(404, "Not found")
            return

        super().do_GET()

    def _handle_state_write(self) -> None:
        route = urllib.parse.urlsplit(self.path).path
        if route != "/api/state":
            self._send_json(404, {"error": "Not found"})
            return
        if not self._is_same_origin():
            self._send_json(403, {"error": "Cross-origin write is not allowed."})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json(400, {"error": "Invalid Content-Length header."})
            return
        if length <= 0 or length > MAX_BODY_BYTES:
            self._send_json(400, {"error": "Request body size is out of range."})
            return
        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            self._send_json(400, {"error": f"Invalid JSON payload: {exc}"})
            return

        try:
            result = self.state_store.write(payload)
        except ConflictError as exc:
            self._send_json(409, {"error": str(exc), "currentRevision": exc.current_revision})
            return
        except ValueError as exc:
            self._send_json(400, {"error": str(exc)})
            return
        except OSError as exc:
            self._send_json(500, {"error": f"Could not save shared state: {exc}"})
            return

        self._send_json(200, result)

    def do_PUT(self) -> None:
        self._handle_state_write()

    def do_POST(self) -> None:
        self._handle_state_write()


class ThreadingStaticServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, server_address, RequestHandlerClass, state_store: StateStore):
        self.state_store = state_store
        super().__init__(server_address, RequestHandlerClass)


def create_server(
    port: int = PORT,
    host: str = "127.0.0.1",
    data_file: str | os.PathLike[str] | None = None,
) -> ThreadingStaticServer:
    resolved_data = data_file or os.environ.get("CHRONO_DATA_FILE") or DEFAULT_DATA_FILE
    store = StateStore(resolved_data)
    return ThreadingStaticServer((host, port), Handler, state_store=store)


def run():
    os.chdir(DIRECTORY)
    url = f"http://127.0.0.1:{PORT}"
    try:
        httpd = create_server(PORT)
    except OSError as exc:
        print(f"Port {PORT} is already in use or unavailable ({exc}).")
        if "--no-browser" not in sys.argv:
            webbrowser.open(url)
        return
    with httpd:
        print("=====================================================")
        print("   CHRONO OLED - High-Precision Browser Stopwatch    ")
        print(f"   Server Active: {url}                           ")
        print(f"   Shared Data:   {httpd.state_store.path}")
        print("=====================================================")
        print("Press Ctrl+C to terminate.")
        if "--no-browser" not in sys.argv:
            webbrowser.open(url)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nServer stopped.")


if __name__ == "__main__":
    run()
