"""本地浏览器预览服务：从转包字节还原墙面，点击解析板内地址。

所有坐标/地址计算都在服务端由 reconstruct.WallOutput 完成，浏览器只负责
Canvas 2D 画点，因此“看到的边界”与“字节里的地址”由同一份几何代码决定。
"""

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from .reconstruct import WallOutput, write_png

INDEX_HTML = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>LED 墙布板预览</title>
<style>
  body { background:#15171c; color:#d8dde6; font-family:-apple-system,"PingFang SC",sans-serif; margin:0; padding:16px; }
  h2 { margin:0 0 8px; font-size:16px; }
  .bar { display:flex; gap:10px; align-items:center; flex-wrap:wrap; margin-bottom:10px; }
  canvas { image-rendering:pixelated; background:#000; border:1px solid #3a3f4b; cursor:crosshair; }
  #info { margin-top:12px; background:#1e222b; border:1px solid #333a47; padding:10px;
          white-space:pre-wrap; font-family:ui-monospace,Menlo,monospace; font-size:12px; min-height:120px; }
  button { background:#2a3140; color:#d8dde6; border:1px solid #454d5e; border-radius:4px; padding:4px 10px; cursor:pointer; }
  button:disabled { opacity:.4; cursor:default; }
  input[type=range] { width:320px; }
  .hint { color:#8b93a3; font-size:12px; }
  label { font-size:13px; }
</style>
</head>
<body>
<h2>LED 墙布板预览（数据来源：接收卡字节顺序回放）</h2>
<div class="bar">
  <button id="prev">上一帧</button>
  <button id="play">播放</button>
  <button id="next">下一帧</button>
  <input id="slider" type="range" min="0" value="0">
  <span id="frameLabel"></span>
  <label>放大 <select id="scale"><option>1</option><option selected>4</option><option>8</option><option>12</option><option>16</option></select></label>
  <label><input id="grid" type="checkbox"> 板缝网格</label>
  <a id="proof"><button>导出本帧校样 PNG</button></a>
</div>
<div class="hint">点击墙面上任意像素，查看该点的板内地址、源图坐标和字节偏移。</div>
<canvas id="wall"></canvas>
<div id="info">就绪。</div>
<script>
const q = new URLSearchParams(location.search);
let frame = 0, playing = false, timer = null, scale = 4, showGrid = false;
let manifest = null, img = null;

async function getJSON(u) { const r = await fetch(u); if (!r.ok) throw new Error(await r.text()); return r.json(); }

async function loadFrame(i) {
  frame = Math.max(0, Math.min(manifest.frame_count - 1, i));
  const url = `/frame.png?frame=${frame}&scale=1&grid=${showGrid ? 1 : 0}&t=${Date.now()}`;
  const b = await (await fetch(url)).blob();
  img = await createImageBitmap(b);
  draw();
  document.getElementById('slider').value = frame;
  document.getElementById('frameLabel').textContent =
    `第 ${frame + 1} / ${manifest.frame_count} 帧（索引 ${frame}），${manifest.fps.toFixed(3)} fps`;
}

function draw() {
  const cv = document.getElementById('wall');
  cv.width = img.width * scale; cv.height = img.height * scale;
  const ctx = cv.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, cv.width, cv.height);
  ctx.drawImage(img, 0, 0, cv.width, cv.height);
  if (showGrid) {
    ctx.strokeStyle = 'rgba(255,80,80,.55)';
    ctx.lineWidth = 1;
    for (const p of manifest.panels) {
      let fw = p.panel_width, fh = p.panel_height;
      if (p.rotation === 90 || p.rotation === 270) [fw, fh] = [fh, fw];
      ctx.strokeRect(p.x * scale + .5, p.y * scale + .5, fw * scale - 1, fh * scale - 1);
    }
  }
}

document.getElementById('wall').addEventListener('click', async (e) => {
  const rect = e.target.getBoundingClientRect();
  const x = Math.floor((e.clientX - rect.left) / scale);
  const y = Math.floor((e.clientY - rect.top) / scale);
  const d = await getJSON(`/click?frame=${frame}&x=${x}&y=${y}`);
  if (!d.covered) {
    document.getElementById('info').textContent =
      `帧 ${d.frame_index}  墙面坐标 (${d.wall_x}, ${d.wall_y})\\n该位置未铺板（允许的空缺区域）。`;
    return;
  }
  document.getElementById('info').textContent =
`帧索引        : ${d.frame_index}（第 ${d.frame_index + 1} 帧）
墙面坐标      : (${d.wall_x}, ${d.wall_y})
板            : ${d.panel_id}    旋转 ${d.rotation}°    扫描 ${d.scan}    首像素 ${d.first_pixel}
板内原生坐标  : u=${d.native_u}, v=${d.native_v}
板内像素序号  : ${d.intra_panel_pixel_index}（板内字节偏移 ${d.intra_panel_byte_offset}）
源图坐标      : (${d.source_x}, ${d.source_y})
链/接收卡     : ${d.chain} / ${d.receiver}（链上第 ${d.chain_position} 块）
链内字节偏移  : ${d.intra_chain_byte_offset}
整帧字节偏移  : ${d.frame_byte_offset}
颜色序        : ${d.color_order}，存储三元组 ${JSON.stringify(d.stored_triplet)}，还原 RGB ${JSON.stringify(d.rgb_after_reconstruction)}
亮度上限      : ${d.brightness_max}`;
});

document.getElementById('prev').onclick = () => loadFrame(frame - 1);
document.getElementById('next').onclick = () => loadFrame(frame + 1);
document.getElementById('slider').oninput = (e) => loadFrame(parseInt(e.target.value, 10));
document.getElementById('scale').onchange = (e) => { scale = parseInt(e.target.value, 10); draw(); };
document.getElementById('grid').onchange = (e) => { showGrid = e.target.checked; loadFrame(frame); };
document.getElementById('play').onclick = (e) => {
  playing = !playing;
  e.target.textContent = playing ? '暂停' : '播放';
  if (playing) {
    const interval = 1000 / manifest.fps;
    timer = setInterval(() => loadFrame(frame >= manifest.frame_count - 1 ? 0 : frame + 1), interval);
  } else clearInterval(timer);
};

(async () => {
  manifest = await getJSON('/manifest');
  document.getElementById('slider').max = manifest.frame_count - 1;
  document.getElementById('proof').href = `/proof.png?frame=0&grid=1`;
  await loadFrame(0);
  document.getElementById('slider').addEventListener('change', () => {
    document.getElementById('proof').href = `/proof.png?frame=${frame}&grid=1`;
  });
})();
</script>
</body>
</html>
"""


def make_handler(output: WallOutput):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass

        def _send(self, status, ctype, body):
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _json(self, obj, status=200):
            self._send(status, "application/json; charset=utf-8",
                       json.dumps(obj, ensure_ascii=False).encode("utf-8"))

        def do_GET(self):
            parsed = urlparse(self.path)
            qs = parse_qs(parsed.query)
            try:
                if parsed.path in ("/", "/index.html"):
                    self._send(200, "text/html; charset=utf-8",
                               INDEX_HTML.encode("utf-8"))
                elif parsed.path == "/manifest":
                    self._json(output.manifest)
                elif parsed.path == "/frame.png":
                    frame = int(qs.get("frame", ["0"])[0])
                    grid = qs.get("grid", ["0"])[0] == "1"
                    rgb = output.reconstruct_wall(frame)
                    self._png_response(rgb, grid)
                elif parsed.path == "/proof.png":
                    frame = int(qs.get("frame", ["0"])[0])
                    grid = qs.get("grid", ["1"])[0] == "1"
                    rgb = output.reconstruct_wall(frame)
                    self._png_response(rgb, grid, download=True, frame=frame)
                elif parsed.path == "/click":
                    frame = int(qs["frame"][0])
                    x = int(qs["x"][0])
                    y = int(qs["y"][0])
                    self._json(output.resolve_click(frame, x, y))
                else:
                    self._json({"error": "未知路径"}, 404)
            except Exception as exc:
                self._json({"error": str(exc)}, 400)

        def _png_response(self, rgb, grid, download=False, frame=0):
            rects = None
            if grid:
                rects = []
                for p in output.manifest["panels"]:
                    fw, fh = p["panel_width"], p["panel_height"]
                    if p["rotation"] in (90, 270):
                        fw, fh = fh, fw
                    rects.append((p["x"], p["y"], fw, fh))
            body = write_png(None, rgb, output.wall_w, output.wall_h, rects)
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            if download:
                self.send_header(
                    "Content-Disposition",
                    f'attachment; filename="wall_proof_frame_{frame:06d}.png"',
                )
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    return Handler


def serve(out_dir, host="127.0.0.1", port=8765):
    output = WallOutput(out_dir)
    server = ThreadingHTTPServer((host, port), make_handler(output))
    return server, output
