"""Dependency-free local HTTP server + Canvas viewer assets.

The server binds loopback only and serves one configured WAV (passed on the
command line); it never exposes arbitrary filesystem paths. The JSON API is a
thin wrapper around :func:`wavecache.query.query_peaks`.
"""

from __future__ import annotations

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Optional
from urllib.parse import parse_qs, urlparse

from .cache import CacheError, cache_dir_for, validate_cache
from .query import query_peaks
from .wav import WavReader

WEB_DIR = Path(__file__).resolve().parent / "web"

_STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/styles.css": ("styles.css", "text/css; charset=utf-8"),
}


class ViewerState:
    """Holds the validated manifest and a thread-safe-ish WavReader."""

    def __init__(self, wav_path: str, cache_dir: Optional[str] = None):
        self.wav_path = str(Path(wav_path).expanduser().resolve())
        self.cache_dir = (
            str(Path(cache_dir).expanduser().resolve())
            if cache_dir is not None
            else str(cache_dir_for(self.wav_path))
        )
        self.manifest = validate_cache(self.wav_path, self.cache_dir)
        self.wav = WavReader(self.wav_path)

    def close(self) -> None:
        self.wav.close()

    def check_fresh(self) -> None:
        """Cheap per-request guard against a source replaced after startup.

        Full SHA-256 / level hashes are verified at startup (and by the CLI);
        here we only compare stat identity so drag queries stay fast. A
        same-size/mtime-preserving edit is still caught by the startup hash
        on the next launch or by `wavecache info`.
        """
        src = self.manifest.get("source", {})
        try:
            st = os.stat(self.wav_path)
        except OSError as exc:
            raise CacheError(f"source WAV unavailable: {exc}") from exc
        if src.get("size") is not None and st.st_size != src["size"]:
            raise CacheError(
                "源 WAV 文件大小已变化，缓存失效；请重新运行 "
                "`python3 -m wavecache.cli build <wav>` 或重启 serve"
            )
        if src.get("mtime_ns") is not None and st.st_mtime_ns != src["mtime_ns"]:
            raise CacheError(
                "源 WAV 文件已修改，缓存失效；请重新构建或重启 serve"
            )

    def info_payload(self) -> dict:
        info = self.wav.info
        return {
            "wav": {
                "path": info.path,
                "name": Path(info.path).name,
                "channels": info.channels,
                "sample_rate": info.sample_rate,
                "sampwidth": info.sampwidth,
                "frames": info.frames,
                "duration_sec": round(info.duration_sec, 6),
                "encoding": info.encoding,
            },
            "cache": {
                "dir": self.cache_dir,
                "base_bucket": int(self.manifest["base_bucket"]),
                "levels": [
                    {
                        "index": int(lv["index"]),
                        "span": int(lv["span"]),
                        "buckets": int(lv["buckets"]),
                    }
                    for lv in self.manifest["levels"]
                ],
            },
        }


def make_handler(state: ViewerState):
    class WaveHandler(BaseHTTPRequestHandler):
        server_version = "WaveCache/0.1"

        def log_message(self, fmt, *args):  # quiet by default
            return

        # -- helpers -------------------------------------------------------
        def _send_json(self, payload: dict, status: int = 200) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _send_static(self, key: str) -> None:
            filename, ctype = _STATIC[key]
            path = WEB_DIR / filename
            try:
                body = path.read_bytes()
            except OSError:
                self.send_error(404, "viewer asset missing")
                return
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(body)

        # -- routing -------------------------------------------------------
        def do_GET(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            route = parsed.path
            try:
                if route in _STATIC:
                    self._send_static(route)
                    return
                if route.startswith("/api/"):
                    state.check_fresh()
                if route == "/api/info":
                    self._send_json({"ok": True, **state.info_payload()})
                    return
                if route == "/api/peaks":
                    self._handle_peaks(parse_qs(parsed.query))
                    return
                self.send_error(404, "unknown route")
            except (ValueError, CacheError) as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=400)
            except Exception as exc:  # keep the server alive
                self._send_json({"ok": False, "error": f"internal: {exc}"},
                                status=500)

        def _handle_peaks(self, qs: dict) -> None:
            def opt_float(name: str) -> Optional[float]:
                if name not in qs or qs[name][0] == "":
                    return None
                return float(qs[name][0])

            def opt_int(name: str, default: int) -> int:
                if name not in qs or qs[name][0] == "":
                    return default
                return int(qs[name][0])

            width = max(1, min(opt_int("width", 1200), 4096))
            exact_flag = qs.get("exact", ["0"])[0] in ("1", "true", "yes")
            start_sec = opt_float("start")
            end_sec = opt_float("end")
            result = query_peaks(
                state.wav,
                state.manifest,
                start_sec=start_sec,
                end_sec=end_sec,
                columns=width,
                exact=exact_flag,
                cache_dir=state.cache_dir,
            )
            self._send_json(
                {
                    "ok": True,
                    "query": {
                        "start_frame": result.start_frame,
                        "end_frame": result.end_frame,
                        "columns": result.columns,
                        "mode": result.mode,
                        "level": result.level,
                        "span": result.span,
                        "sample_rate": result.sample_rate,
                        "duration_sec": round(result.duration_sec, 6),
                    },
                    "channels": result.normalized(),
                }
            )

    return WaveHandler


def create_server(
    wav_path: str,
    host: str = "127.0.0.1",
    port: int = 8765,
    cache_dir: Optional[str] = None,
) -> tuple[ThreadingHTTPServer, ViewerState]:
    """Create (but do not serve) the HTTP server. The caller owns shutdown."""
    state = ViewerState(wav_path, cache_dir)
    httpd = ThreadingHTTPServer((host, port), make_handler(state))
    httpd.daemon_threads = True
    return httpd, state
