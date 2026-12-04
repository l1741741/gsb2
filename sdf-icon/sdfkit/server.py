"""Local interactive preview server (stdlib HTTP only).

Serves a small HTML page with zoom / fill / stroke controls.  Each change
re-renders the comparison board in Python and returns it as a PNG, so the
browser preview uses exactly the same code path as the CLI and tests.

Run::

    python3 -m sdfkit serve samples/ring.png --port 8765

Only binds to localhost.  No external assets, no third-party packages.
"""

import json
import os
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from .pngcodec import decode_png, encode_png
from .preview import (PreviewError, PreviewSettings, render_preview,
                      supported_ranges)
from .sdf import SDFError, build_sdf


_INDEX_HTML = """<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>图标距离场预览</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font: 14px/1.5 -apple-system, "Segoe UI", sans-serif;
         background: #14171c; color: #e6e9ef; }
  header { padding: 12px 16px; border-bottom: 1px solid #2b313c;
           display: flex; flex-wrap: wrap; gap: 16px; align-items: center; }
  h1 { font-size: 16px; margin: 0 8px 0 0; font-weight: 600; }
  label { display: flex; gap: 6px; align-items: center; }
  input[type=range] { width: 120px; }
  input[type=color] { width: 34px; height: 24px; border: 0; padding: 0;
                      background: none; }
  main { padding: 16px; overflow: auto; }
  canvas, img { image-rendering: pixelated; max-width: 100%; }
  #warn { color: #ffb020; padding: 0 16px 12px; font-family: ui-monospace, monospace; }
  .badge { color: #9aa4b2; font-family: ui-monospace, monospace; }
</style>
</head>
<body>
<header>
  <h1>图标距离场预览</h1>
  <label>缩放 <input id="zoom" type="range" min="1" max="32" step="1" value="8">
    <span id="zoomv" class="badge">8x</span></label>
  <label>描边 <input id="stroke" type="range" min="0" max="40" step="1" value="0">
    <span id="strokev" class="badge">0px</span></label>
  <label>填充 <input id="fill" type="color" value="#ffffff"></label>
  <label>描边色 <input id="strokeColor" type="color" value="#ff9a1f"></label>
  <label>模式
    <select id="mode">
      <option value="both" selected>并排比较</option>
      <option value="sdf">仅距离场</option>
      <option value="source">仅原图</option>
    </select></label>
</header>
<div id="warn"></div>
<main><img id="board" alt="preview"></main>
<script>
const el = (id) => document.getElementById(id);
function update() {
  const zoom = el('zoom').value, stroke = el('stroke').value;
  el('zoomv').textContent = zoom + 'x';
  el('strokev').textContent = stroke + 'px';
  const q = new URLSearchParams({
    zoom, stroke, fill: el('fill').value, stroke_color: el('strokeColor').value,
    mode: el('mode').value,
  });
  el('board').src = '/render?' + q.toString();
  fetch('/info?' + q.toString()).then(r => r.json()).then(info => {
    el('warn').textContent = info.warning || ('支持范围：' + info.support.message);
  });
}
for (const id of ['zoom', 'stroke', 'fill', 'strokeColor', 'mode']) {
  el(id).addEventListener('input', update);
}
update();
</script>
</body>
</html>
"""


def _settings_from(query):
    q = parse_qs(query)
    def one(name, default):
        return q.get(name, [default])[0]
    return PreviewSettings(
        zoom=float(one("zoom", "8")),
        fill=one("fill", "#ffffff"),
        stroke_width=float(one("stroke", "0")),
        stroke_color=one("stroke_color", "#ff9a1f"),
        background=one("background", "#1c2028"),
        mode=one("mode", "both"),
        label=one("label", "1") != "0",
    )


class _Handler(BaseHTTPRequestHandler):
    icon = None            # populated by make_server
    display_name = "icon"

    def log_message(self, fmt, *args):  # quieter console
        pass

    def _fail(self, message, status=HTTPStatus.BAD_REQUEST):
        body = json.dumps({"error": message}).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urlparse(self.path)
        try:
            if parsed.path in ("/", "/index.html"):
                body = _INDEX_HTML.encode("utf-8")
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            settings = _settings_from(parsed.query)
            if parsed.path == "/render":
                board, _meta = render_preview(self.icon, settings)
                body = encode_png(board)
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "image/png")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
                return
            if parsed.path == "/info":
                info = {
                    "zoom": settings.zoom,
                    "stroke_width_px": settings.stroke_width,
                    "distance_range": self.icon.distance_range,
                    "support": supported_ranges(self.icon, settings.zoom,
                                                settings.stroke_width),
                    "empty": self.icon.empty,
                    "full": self.icon.full,
                    "pieces": self.icon.meta.get("piece_count"),
                    "holes": self.icon.meta.get("hole_count"),
                    "offset": [self.icon.offset_x, self.icon.offset_y],
                }
                info["warning"] = None if info["support"]["ok"] else info["support"]["message"]
                body = json.dumps(info, ensure_ascii=False).encode("utf-8")
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self._fail("unknown path %s" % parsed.path, HTTPStatus.NOT_FOUND)
        except (PreviewError, SDFError, ValueError) as exc:
            self._fail(str(exc))
        except BrokenPipeError:
            pass


def make_server(icon, host="127.0.0.1", port=8765):
    handler = type("Handler", (_Handler,), {"icon": icon})
    return ThreadingHTTPServer((host, port), handler)


def serve_sample(path_or_name, port=8765, threshold=0.5, distance_range=16,
                 supersample=None):
    """Load an icon from ``path_or_name`` and serve the preview UI."""
    from .samples import SAMPLES
    if os.path.exists(path_or_name):
        image = decode_png(path_or_name)
        name = os.path.basename(path_or_name)
    elif path_or_name in SAMPLES:
        image = SAMPLES[path_or_name]()
        name = path_or_name
    else:
        raise FileNotFoundError(path_or_name)
    icon = build_sdf(image, threshold=threshold, distance_range=distance_range,
                     supersample=supersample)
    server = make_server(icon, port=port)
    print("Previewing %s at http://127.0.0.1:%d/ (Ctrl-C to stop)" % (name, port))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0
