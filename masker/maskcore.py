"""遮盖核心逻辑: 关键帧插值、切镜分段、外扩取整、裁剪与确定性合成。

坐标约定:
  - 帧序号为显示帧序号, 从 0 开始。
  - 矩形为 [x, y, w, h], 浮点; 取整时向外扩 (floor 起点 / ceil 终点),
    保证所有需要遮盖的像素都包含在结果里。
  - 整数矩形以 (x0, y0, x1, y1) 半开区间表示, 并裁剪到画面实际范围。
"""
from __future__ import annotations

import json
import math
import re
import subprocess
from fractions import Fraction

EPS = 1e-9  # 浮点误差容差, 避免整数坐标因浮点噪声多扩一像素


# ---------------------------------------------------------------- 探测

def probe_video(path):
    """返回 {width, height, fps(Fraction), has_audio}。"""
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0",
         "-show_entries", "stream=width,height,avg_frame_rate,r_frame_rate",
         "-of", "json", path],
        capture_output=True, text=True, check=True).stdout
    st = json.loads(out)["streams"][0]
    aout = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "a",
         "-show_entries", "stream=index", "-of", "json", path],
        capture_output=True, text=True, check=True).stdout
    fps = Fraction(st["avg_frame_rate"])
    r_fps = Fraction(st["r_frame_rate"])
    if r_fps != fps:
        # 输入约定为固定帧率; 不一致时给出警告, 按 avg 处理
        print(f"警告: r_frame_rate({r_fps}) != avg_frame_rate({fps}), 按 {fps} 处理")
    return {
        "width": int(st["width"]),
        "height": int(st["height"]),
        "fps": fps,
        "has_audio": bool(json.loads(aout)["streams"]),
    }


def count_frames(path):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-count_frames",
         "-show_entries", "stream=nb_read_frames", "-of", "json", path],
        capture_output=True, text=True, check=True).stdout
    return int(json.loads(out)["streams"][0]["nb_read_frames"])


def stream_info(path):
    out = subprocess.run(
        ["ffprobe", "-v", "error",
         "-show_entries", "stream=codec_type,codec_name:format=duration",
         "-of", "json", path],
        capture_output=True, text=True, check=True).stdout
    return json.loads(out)


# ---------------------------------------------------------------- 切镜检测

def detect_cuts(path, fps, threshold=0.1):
    """返回切镜后的第一帧序号列表 (升序, 不含 0)。"""
    proc = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostats", "-i", path,
         "-vf", f"select='gt(scene,{threshold})',metadata=print",
         "-an", "-f", "null", "-"],
        capture_output=True, text=True)
    cuts = set()
    for m in re.finditer(r"pts_time:([0-9.]+)", proc.stderr):
        f = int(round(float(m.group(1)) * float(fps)))
        if f > 0:
            cuts.add(f)
    return sorted(cuts)


# ---------------------------------------------------------------- 插值

def lerp(a, b, t):
    return a + (b - a) * t


def interp_keys(keys, f):
    """keys: 按帧号升序的 [(frame, [x,y,w,h])]; 两端外取最近关键帧 (钳制)。"""
    if f <= keys[0][0]:
        return list(keys[0][1])
    if f >= keys[-1][0]:
        return list(keys[-1][1])
    for i in range(len(keys) - 1):
        f1, r1 = keys[i]
        f2, r2 = keys[i + 1]
        if f1 <= f <= f2:
            t = (f - f1) / (f2 - f1)
            return [lerp(a, b, t) for a, b in zip(r1, r2)]
    raise AssertionError("unreachable")


# ---------------------------------------------------------------- 取整与裁剪

def round_out(rect):
    """[x,y,w,h] 浮点 -> (x0,y0,x1,y1) 整数半开区间, 向外取整。"""
    x, y, w, h = rect
    return (math.floor(x + EPS), math.floor(y + EPS),
            math.ceil(x + w - EPS), math.ceil(y + h - EPS))


def clip_rect(box, width, height):
    """裁剪到画面内; 完全在画面外返回 None。"""
    x0, y0, x1, y1 = box
    if x1 <= 0 or y1 <= 0 or x0 >= width or y0 >= height:
        return None
    return (max(0, x0), max(0, y0), min(width, x1), min(height, y1))


# ---------------------------------------------------------------- 计划构建

def normalize_segments(obj):
    """解析对象的分段关键帧 -> [sorted [(frame, rect)], ...], 并做基本校验。"""
    segs = []
    for seg in obj["segments"]:
        seen = {}
        for k in seg["keys"]:
            seen[int(k["frame"])] = [float(v) for v in k["rect"]]
        keys = sorted(seen.items())
        if not keys:
            raise ValueError(f"对象 {obj['id']} 存在空分段")
        segs.append(keys)
    return segs


def build_plan(spec, cuts, width, height):
    """根据关键帧记录与切镜点构建逐帧遮盖计划。

    返回 (plan, report):
      plan: {frame: [(obj_id, color, (x0,y0,x1,y1)), ...]}  (仅含需要遮盖的帧)
      report: {"offscreen": [...], "events": [...]}
    同一帧内多个框按对象 id 排序, 重叠区域颜色与输入顺序无关。
    """
    plan = {}
    offscreen = []
    events = []

    for obj in spec["objects"]:
        oid = obj["id"]
        color = [int(c) for c in obj.get("color", [0, 0, 0])]
        for si, keys in enumerate(normalize_segments(obj)):
            a, b = keys[0][0], keys[-1][0]
            # 切镜点落在区间 (a, b] 内时, 在该帧断开, 插值不跨越切镜
            splits = [c for c in cuts if a < c <= b]
            if splits:
                events.append(f"对象 {oid} 分段#{si} 在切镜帧 {splits} 处断开")
            bounds = [a] + splits + [b + 1]
            for lo, hi_ex in zip(bounds, bounds[1:]):
                hi = hi_ex - 1
                in_keys = [k for k in keys if lo <= k[0] <= hi]
                if not in_keys:
                    held = interp_keys(keys, lo)
                    events.append(
                        f"对象 {oid} 分段#{si} 帧 {lo}-{hi} 无区间内关键帧, "
                        f"保持切镜处取值 {held}")
                for f in range(lo, hi + 1):
                    if not in_keys:
                        rect = held
                    elif len(in_keys) == 1:
                        rect = list(in_keys[0][1])
                    else:
                        rect = interp_keys(in_keys, f)
                    x, y, w, h = rect
                    if w <= 0 or h <= 0:
                        events.append(f"对象 {oid} 帧 {f} 矩形非法 {[x, y, w, h]}, 跳过")
                        continue
                    box = clip_rect(round_out(rect), width, height)
                    if box is None:
                        offscreen.append({"frame": f, "object": oid,
                                          "rect_float": [round(v, 4) for v in rect]})
                        continue
                    plan.setdefault(f, []).append((oid, color, box))

    for f in plan:
        plan[f].sort(key=lambda item: item[0])  # 按对象 id 排序, 与输入顺序无关
    return plan, {"offscreen": offscreen, "events": events}


# ---------------------------------------------------------------- 绘制与读写

def draw_rects(buf, width, rects):
    """在 rgb24 bytearray 上按给定顺序填充实心矩形。"""
    for _oid, color, (x0, y0, x1, y1) in rects:
        row = bytes(color) * (x1 - x0)
        for y in range(y0, y1):
            off = (y * width + x0) * 3
            buf[off:off + (x1 - x0) * 3] = row


def decode_frames(path, width, height):
    """逐帧产出 bytearray (rgb24)。"""
    proc = subprocess.Popen(
        ["ffmpeg", "-v", "error", "-i", path,
         "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
        stdout=subprocess.PIPE)
    size = width * height * 3
    n = 0
    while True:
        chunk = proc.stdout.read(size)
        if len(chunk) < size:
            break
        yield n, bytearray(chunk)
        n += 1
    proc.wait()
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg 解码失败: {path}")


class VideoWriter:
    """rgb24 帧 -> H.264 MP4; 源片有音轨时整体拷贝, 保持可听内容与相对时间。"""

    def __init__(self, out_path, src_path, width, height, fps, crf=12):
        self.proc = subprocess.Popen(
            ["ffmpeg", "-y", "-v", "error",
             "-f", "rawvideo", "-pix_fmt", "rgb24",
             "-s", f"{width}x{height}", "-r", str(fps), "-i", "pipe:0",
             "-i", src_path,
             "-map", "0:v:0", "-map", "1:a?",
             "-c:v", "libx264", "-preset", "medium", "-crf", str(crf),
             # yuv444p: 避免二次色度抽样, 框外画面尽量保持源片像素
             "-pix_fmt", "yuv444p",
             "-c:a", "copy", "-movflags", "+faststart", out_path],
            stdin=subprocess.PIPE)

    def write(self, buf):
        self.proc.stdin.write(bytes(buf))

    def close(self):
        self.proc.stdin.close()
        self.proc.wait()
        if self.proc.returncode != 0:
            raise RuntimeError("ffmpeg 编码失败")


# ---------------------------------------------------------------- 规格读写

def load_spec(path):
    with open(path, "r", encoding="utf-8") as fh:
        spec = json.load(fh)
    ids = [o["id"] for o in spec["objects"]]
    if len(ids) != len(set(ids)):
        raise ValueError("对象 id 重复")
    return spec
