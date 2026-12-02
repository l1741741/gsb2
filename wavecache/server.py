"""Local-only HTTP server: serves the Canvas viewer and the query API.

The server binds to 127.0.0.1 by default and exposes no remote surface.
Every envelope request re-checks the source stat signature; a changed
source or corrupt cache yields HTTP 409 with a machine-readable error and
never envelope data.  ``POST /api/rebuild`` atomically rebuilds the cache.
"""

from __future__ import annotations

import json
import mimetypes
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from .builder import build_cache, ensure_cache
from .store import CacheError, CacheStore, SourceChanged, cache_dir_for

VIEWER_DIR = os.path.abspath(
    os.path.join(os.path.dirname(__file__), os.pardir, "viewer")
)

STATIC_FILES = {
    "/": "index.html",
    "/index.html": "index.html",
    "/wave.js": "wave.js",
    "/app.js": "app.js",
    "/styles.css": "styles.css",
}


class WaveCacheState:
    def __init__(self, wav_path: str, cache_dir: str | None = None):
        self.wav_path = os.path.abspath(wav_path)
        self.cache_dir = cache_dir_for(self.wav_path, cache_dir)
        # One reentrant lock serializes API use against cache rebuilds: a
        # rebuild atomically swaps the cache directory (and removes the old
        # one), so an in-flight query must not touch paths mid-swap.  Local
        # single-user tool; query critical sections are short range reads.
        self.state_lock = threading.RLock()
        self.store: CacheStore | None = None
        self.rebuild_in_progress = False

    def open_store(self, *, rebuild_if_invalid: bool = True) -> CacheStore:
        with self.state_lock:
            if self.store is None:
                store, _rebuilt = ensure_cache(self.wav_path, self.cache_dir)
                self.store = store
            return self.store

    def rebuild(self) -> CacheStore:
        with self.state_lock:
            self.rebuild_in_progress = True
            try:
                build_cache(self.wav_path, self.cache_dir)
                self.store = CacheStore.open(cache_dir=self.cache_dir, verify_checksums=True)
                return self.store
            finally:
                self.rebuild_in_progress = False


def make_handler(state: WaveCacheState) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        server_version = "WaveCache/1.0"
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args) -> None:  # quieter logs
            if os.environ.get("WAVECACHE_HTTP_LOG"):
                super().log_message(fmt, *args)

        # -- helpers ----------------------------------------------------

        def _send_json(self, obj: dict, status: int = 200) -> None:
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _send_static(self, rel_name: str) -> None:
            full = os.path.abspath(os.path.join(VIEWER_DIR, rel_name))
            if os.path.commonpath([full, VIEWER_DIR]) != VIEWER_DIR or not os.path.isfile(full):
                self._send_json({"error": "not_found", "path": rel_name}, 404)
                return
            ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
            if full.endswith(".js"):
                ctype = "text/javascript; charset=utf-8"
            elif full.endswith(".html"):
                ctype = "text/html; charset=utf-8"
            try:
                with open(full, "rb") as fh:
                    body = fh.read()
            except OSError as exc:
                self._send_json({"error": "read_failed", "detail": str(exc)}, 500)
                return
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(body)

        def _query_params(self) -> dict:
            parsed = urlparse(self.path)
            qs = parse_qs(parsed.query)
            return {k: v[0] for k, v in qs.items()}

        def _parse_interval(self, params: dict, store: CacheStore) -> tuple[int, int]:
            total = int(store.manifest["total_frames"])
            rate = int(store.manifest["sample_rate"])
            if "start_frame" in params or "end_frame" in params:
                start = int(float(params.get("start_frame", "0")))
                end = int(float(params.get("end_frame", str(total))))
            else:
                start_sec = float(params.get("start", "0"))
                end_sec = float(params.get("end", str(total / rate)))
                start = int(round(start_sec * rate))
                end = int(round(end_sec * rate))
            start = max(0, min(start, total))
            end = max(0, min(end, total))
            if end <= start:
                raise ValueError("interval must have end > start")
            return start, end

        def _info_payload(self, store: CacheStore) -> dict:
            src = store.manifest["source"]
            stale_reason = None
            try:
                store.check_source()
                cache_valid = True
            except SourceChanged as exc:
                cache_valid = False
                stale_reason = str(exc)
            return {
                "format": "wavecache/1",
                "wav": {
                    "path": store.wav_path,
                    "sample_rate": int(store.manifest["sample_rate"]),
                    "channels": int(store.manifest["channels"]),
                    "bits_per_sample": int(store.manifest.get("bits_per_sample", 0)),
                    "encoding": store.manifest.get("encoding", "pcm"),
                    "total_frames": int(store.manifest["total_frames"]),
                    "duration": int(store.manifest["total_frames"])
                    / int(store.manifest["sample_rate"]),
                },
                "cache": {
                    "cache_dir": store.cache_dir,
                    "valid": cache_valid,
                    "stale_reason": stale_reason,
                    "base_bucket_frames": int(store.manifest["base_bucket_frames"]),
                    "levels": [
                        {
                            "level": int(lv["level"]),
                            "bucket_frames": int(lv["bucket_frames"]),
                            "buckets": int(lv["buckets"]),
                        }
                        for lv in store.manifest["levels"]
                    ],
                },
                "source": {
                    "size": int(src["size"]),
                    "mtime_ns": int(src["mtime_ns"]),
                    "sha256": src.get("sha256"),
                },
                "rebuild_in_progress": state.rebuild_in_progress,
            }

        # -- routing ----------------------------------------------------

        def do_GET(self) -> None:  # noqa: N802
            path = urlparse(self.path).path
            if path in STATIC_FILES:
                self._send_static(STATIC_FILES[path])
                return
            if path == "/api/info":
                with state.state_lock:
                    try:
                        store = state.open_store()
                        self._send_json(self._info_payload(store))
                    except CacheError as exc:
                        self._send_json({"error": "cache_invalid", "detail": str(exc)}, 409)
                    except FileNotFoundError as exc:
                        self._send_json({"error": "source_missing", "detail": str(exc)}, 404)
                return
            if path == "/api/envelope":
                with state.state_lock:
                    try:
                        store = state.open_store()
                        params = self._query_params()
                        start, end = self._parse_interval(params, store)
                        pixels = int(float(params.get("pixels", "1200")))
                        env = store.query(start, end, pixels)
                        self._send_json(env.to_dict())
                    except SourceChanged as exc:
                        self._send_json(
                            {"error": "source_changed", "detail": str(exc),
                             "rebuild_endpoint": "POST /api/rebuild"},
                            409,
                        )
                    except CacheInvalid as exc:
                        self._send_json({"error": "cache_invalid", "detail": str(exc)}, 409)
                    except (ValueError, TypeError) as exc:
                        self._send_json({"error": "bad_request", "detail": str(exc)}, 400)
                    except CacheError as exc:
                        self._send_json({"error": "cache_error", "detail": str(exc)}, 500)
                return
            self._send_json({"error": "not_found", "path": path}, 404)

        def do_POST(self) -> None:  # noqa: N802
            path = urlparse(self.path).path
            if path == "/api/rebuild":
                try:
                    length = int(self.headers.get("Content-Length", "0") or 0)
                    if length:
                        self.rfile.read(length)  # discard optional body
                    store = state.rebuild()
                    self._send_json({"ok": True, **self._info_payload(store)})
                except Exception as exc:  # build failure must be reported, not cached
                    self._send_json({"ok": False, "error": "rebuild_failed",
                                     "detail": str(exc)}, 500)
                return
            self._send_json({"error": "not_found", "path": path}, 404)

    return Handler


def create_server(
    wav_path: str,
    host: str = "127.0.0.1",
    port: int = 8765,
    cache_dir: str | None = None,
    *,
    build_if_missing: bool = True,
) -> ThreadingHTTPServer:
    state = WaveCacheState(wav_path, cache_dir)
    if build_if_missing:
        state.open_store()  # builds or verifies before accepting connections
    handler = make_handler(state)
    httpd = ThreadingHTTPServer((host, port), handler)
    httpd.state = state  # type: ignore[attr-defined]
    return httpd


def serve_forever(
    wav_path: str,
    host: str = "127.0.0.1",
    port: int = 8765,
    cache_dir: str | None = None,
) -> None:
    httpd = create_server(wav_path, host, port, cache_dir)
    actual_port = httpd.server_address[1]
    print(f"WAVECACHE_READY http://{host}:{actual_port}/", flush=True)
    print(f"source: {os.path.abspath(wav_path)}", flush=True)
    print(f"cache:  {httpd.state.cache_dir}", flush=True)
    print("Ctrl-C to stop.", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
