import json
import pathlib
import socket
import socketserver
import tempfile
import threading
import urllib.error
import urllib.request

from server import create_server


def _request_json(url: str, method: str = "GET", payload: dict | None = None, headers: dict | None = None):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req_headers = {"Content-Type": "application/json"} if payload is not None else {}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, data=data, method=method, headers=req_headers)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, dict(resp.headers.items()), json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8")
        return exc.code, dict(exc.headers.items()), json.loads(body) if body.startswith("{") else body


def _sample_data(revision: str = "rev-1", note: str = "Initial note") -> dict:
    return {
        "version": 2,
        "revision": revision,
        "subjects": [{"id": "sub-1", "name": "Overall Work", "hidden": False}],
        "entries": [],
        "sessions": [],
        "notes": {"2026-12-05": note},
        "imports": [],
        "settings": {"theme": "violet"},
    }


def _sample_draft(revision: str = "draft-1", elapsed: int = 0) -> dict:
    return {
        "version": 2,
        "id": "session-1",
        "activeSubjectId": "sub-1",
        "running": False,
        "startedAt": 0,
        "elapsed": elapsed,
        "blockElapsed": elapsed,
        "blocks": [],
        "lastChime": 0,
        "needsReview": False,
        "legacyNotice": False,
        "revision": revision,
        "documentToken": "initial",
    }


def test_health():
    with tempfile.TemporaryDirectory() as tmp:
        data_file = pathlib.Path(tmp) / "data" / "chrono-state.json"
        server = create_server(0, data_file=data_file)
        assert isinstance(server, socketserver.ThreadingTCPServer)
        assert server.allow_reuse_address is True
        base_url = f"http://127.0.0.1:{server.server_address[1]}"
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()

        idle_client = None
        try:
            # Hold an idle TCP connection open to verify another request does not block.
            idle_client = socket.create_connection(("127.0.0.1", server.server_address[1]), timeout=5)

            req = urllib.request.urlopen(base_url + "/", timeout=5)
            status = req.status
            content = req.read().decode("utf-8")
            assert status == 200, f"Expected 200, got {status}"
            assert "CHRONO FOCUS" in content, "CHRONO FOCUS not found in HTML"
            assert "styles.css" in content, "styles.css not found in HTML"
            assert "app.js" in content, "app.js not found in HTML"

            # Check styles.css
            css_req = urllib.request.urlopen(base_url + "/styles.css", timeout=5)
            assert css_req.status == 200
            css_content = css_req.read().decode("utf-8")
            assert "#000000" in css_content

            # Check app.js
            js_req = urllib.request.urlopen(base_url + "/app.js", timeout=5)
            assert js_req.status == 200
            js_content = js_req.read().decode("utf-8")
            assert "ChronoStopwatch" in js_content

            # Check worker.js and core.js
            worker_req = urllib.request.urlopen(base_url + "/worker.js", timeout=5)
            assert worker_req.status == 200
            core_req = urllib.request.urlopen(base_url + "/core.js", timeout=5)
            assert core_req.status == 200
            assert "core.js" in content
            assert "fonts.googleapis.com" not in content

            # Health endpoint reports empty state initially and allows file:// Origin: null.
            code, headers, body = _request_json(base_url + "/api/health", headers={"Origin": "null"})
            assert code == 200
            assert body["ok"] is True
            assert body["storage"] == "file"
            assert body["hasData"] is False
            assert body["os"] in ("linux", "windows", "macos", None)
            assert headers.get("Access-Control-Allow-Origin") == "null"

            # Random internet origins do not receive CORS headers on health and are blocked on state.
            code, headers, _ = _request_json(base_url + "/api/health", headers={"Origin": "https://example.com"})
            assert code == 200
            assert "Access-Control-Allow-Origin" not in headers
            code, _, _ = _request_json(base_url + "/api/state", headers={"Origin": "https://example.com"})
            assert code == 403

            # Direct static access to /data is blocked.
            try:
                urllib.request.urlopen(base_url + "/data/chrono-state.json", timeout=5)
                raise AssertionError("Expected 404 for /data static path")
            except urllib.error.HTTPError as exc:
                assert exc.code == 404

            # Initial GET /api/state returns empty marker and server OS.
            code, _, state = _request_json(base_url + "/api/state")
            assert code == 200
            assert state["empty"] is True
            assert state["data"] is None
            assert state["os"] in ("linux", "windows", "macos", None)

            # Initial commit writes atomically without creating a backup yet.
            code, _, res = _request_json(
                base_url + "/api/state",
                method="PUT",
                payload={"mode": "commit", "expectedDataRevision": None, "data": _sample_data("rev-1"), "draft": _sample_draft("draft-1")},
            )
            assert code == 200
            assert res["ok"] is True
            assert data_file.is_file()

            # Health now reports hasData: True.
            code, _, body = _request_json(base_url + "/api/health")
            assert code == 200
            assert body["hasData"] is True

            # Draft-only update via POST (sendBeacon path) updates draft without creating backups.
            code, _, res = _request_json(
                base_url + "/api/state",
                method="POST",
                payload={"mode": "draft", "draft": _sample_draft("draft-2", elapsed=60000)},
            )
            assert code == 200
            assert res["draftRevision"] == "draft-2"
            backup_dir = data_file.parent / "backups"
            assert not backup_dir.exists() or len(list(backup_dir.glob("auto-*.json"))) == 0

            # Stale commit is rejected with 409 Conflict and preserves existing data.
            code, _, err = _request_json(
                base_url + "/api/state",
                method="PUT",
                payload={"mode": "commit", "expectedDataRevision": "wrong-rev", "data": _sample_data("rev-bad")},
            )
            assert code == 409
            assert err["currentRevision"] == "rev-1"

            # Valid second commit succeeds and creates a rolling backup of rev-1.
            code, _, res = _request_json(
                base_url + "/api/state",
                method="PUT",
                payload={"mode": "commit", "expectedDataRevision": "rev-1", "data": _sample_data("rev-2", note="Updated note")},
            )
            assert code == 200
            assert res["dataRevision"] == "rev-2"
            backups = list(backup_dir.glob("auto-*.json"))
            assert len(backups) == 1
            assert json.loads(backups[0].read_text(encoding="utf-8"))["data"]["notes"]["2026-12-05"] == "Initial note"

            # Subsequent GET reflects both the committed data and preserved draft.
            code, _, state = _request_json(base_url + "/api/state")
            assert code == 200
            assert state["empty"] is False
            assert state["data"]["revision"] == "rev-2"
            assert state["data"]["notes"]["2026-12-05"] == "Updated note"
            assert state["draft"]["elapsed"] == 60000

            # Corrupted disk file returns 500 rather than silently returning empty state.
            data_file.write_text("{corrupt", encoding="utf-8")
            code, _, _ = _request_json(base_url + "/api/state")
            assert code == 500

            print("HEALTH CHECK PASSED: 200 OK for root, assets, and shared state API!")
        finally:
            if idle_client is not None:
                idle_client.close()
            server.shutdown()
            server.server_close()
            t.join(timeout=5)


if __name__ == "__main__":
    test_health()
