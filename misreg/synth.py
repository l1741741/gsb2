"""可重建的错版样图生成器（确定性，无随机）。

生成一张参考图和四张错版抽样图，用于验证测量流程：
  ref.png              参考：7 个位置的套色十字标记 + 非十字干扰色块
  sample_global.png    整体平移 (7.3, -4.1) px + 绕图心旋转 0.6°（模拟照片拍歪）
  sample_single.png    公共平移 (2, 1) px，且品红额外偏移 (+4.5, -2.5) px
  sample_occluded.png  同 single，且 2 号位置的定位点被灰块遮挡
  sample_outlier.png   同 global，且青色 1 号位置的标记额外错位 30 px（异常点）
expected.json 记录全部真值，测试据此断言。

每个位置有两组同心十字（黑⊃黄、青⊃品红），覆盖"同一位置重叠颜色"的情形。
墨色按减色叠印（逐通道乘积）合成：重叠处颜色混合但每种墨都完整存在，
与 colorsep 的叠印分色模型对应；遮挡灰块是不透明覆盖，模拟实物被挡。
"""
import json
import math
import os

from . import pngio

W, H = 800, 600
CENTER = (W / 2, H / 2)

POSITIONS = [
    (120, 120), (680, 120), (120, 480), (680, 480),
    (400, 120), (400, 480), (400, 300),
]

# (颜色, 相对位置偏移, 十字全长, 臂厚)
CROSSES = [
    ("black", (-16, 0), 35, 9),
    ("yellow", (-16, 0), 27, 7),
    ("cyan", (16, 0), 25, 5),
    ("magenta", (16, 0), 13, 3),
]

COLORS = {
    "cyan": (0, 158, 227),
    "magenta": (228, 0, 127),
    "yellow": (249, 221, 0),
    "black": (35, 35, 35),
}

DISTRACTORS = [
    ("rect", "cyan", 60, 300, 20, 14),      # 实心块：填充率排除
    ("circle", "black", 740, 300, 10),      # 圆形：填充率排除
    ("rect", "yellow", 400, 40, 40, 6),     # 长条：长宽比排除
    ("rect", "magenta", 60, 560, 8, 8),     # 小方块：填充率排除
]

GLOBAL = {"theta_deg": 0.6, "t": (7.3, -4.1)}
SINGLE = {"theta_deg": 0.0, "t": (2.0, 1.0), "extra": {"magenta": (4.5, -2.5)}}
OCCLUDED = dict(SINGLE)
OCCLUDED_POS_INDEX = 2
OUTLIER = {"theta_deg": 0.6, "t": (7.3, -4.1),
           "extra": {"cyan": (30.0, 0.0)}, "extra_only_pos": 1}


def _transform(theta_deg, t, x, y):
    a = math.radians(theta_deg)
    c, s = math.cos(a), math.sin(a)
    dx, dy = x - CENTER[0], y - CENTER[1]
    return (c * dx - s * dy + CENTER[0] + t[0],
            s * dx + c * dy + CENTER[1] + t[1])


def _mul_px(row, x, color):
    """减色叠印：把墨色乘到已有像素上（重叠处混合而非覆盖）。"""
    p = 3 * x
    row[p] = row[p] * color[0] // 255
    row[p + 1] = row[p + 1] * color[1] // 255
    row[p + 2] = row[p + 2] * color[2] // 255


def _draw_cross(rows, x, y, size, arm, color):
    hs, ha = size / 2.0, arm / 2.0
    x0 = max(0, int(math.floor(x - hs)))
    x1 = min(W - 1, int(math.ceil(x + hs)))
    y0 = max(0, int(math.floor(y - hs)))
    y1 = min(H - 1, int(math.ceil(y + hs)))
    for yy in range(y0, y1 + 1):
        row = rows[yy]
        for xx in range(x0, x1 + 1):
            if abs(xx - x) <= hs and abs(yy - y) <= hs and \
                    (abs(xx - x) <= ha or abs(yy - y) <= ha):
                _mul_px(row, xx, color)


def _draw_rect(rows, x, y, w, h, color, opaque=False):
    for yy in range(max(0, int(y)), min(H, int(y + h))):
        row = rows[yy]
        for xx in range(max(0, int(x)), min(W, int(x + w))):
            if opaque:
                row[3 * xx:3 * xx + 3] = bytes(color)
            else:
                _mul_px(row, xx, color)


def _draw_circle(rows, cx, cy, r, color):
    for yy in range(int(cy - r), int(cy + r) + 1):
        if not (0 <= yy < H):
            continue
        row = rows[yy]
        for xx in range(int(cx - r), int(cx + r) + 1):
            if 0 <= xx < W and (xx - cx) ** 2 + (yy - cy) ** 2 <= r * r:
                _mul_px(row, xx, color)


def render(spec):
    """spec: {theta_deg, t, extra?, extra_only_pos?, occlude_pos?} -> RGB 行。"""
    rows = [bytearray((255, 255, 255) * W) for _ in range(H)]
    for kind, cname, *geom in DISTRACTORS:
        if kind == "rect":
            _draw_rect(rows, geom[0], geom[1], geom[2], geom[3], COLORS[cname])
        else:
            _draw_circle(rows, geom[0], geom[1], geom[2], COLORS[cname])
    extra = spec.get("extra", {})
    for pi, (px, py) in enumerate(POSITIONS):
        for cname, (ox, oy), size, arm in CROSSES:
            ex, ey = extra.get(cname, (0.0, 0.0))
            if "extra_only_pos" in spec and pi != spec["extra_only_pos"]:
                ex, ey = 0.0, 0.0
            x, y = _transform(spec["theta_deg"], spec["t"], px + ox, py + oy)
            _draw_cross(rows, x + ex, y + ey, size, arm, COLORS[cname])
    if "occlude_pos" in spec:
        px, py = POSITIONS[spec["occlude_pos"]]
        x, y = _transform(spec["theta_deg"], spec["t"], px, py)
        _draw_rect(rows, x - 35, y - 18, 70, 36, (80, 80, 80), opaque=True)
    return rows


def generate(out_dir):
    """生成全部样图与 expected.json，返回真值 dict。"""
    os.makedirs(out_dir, exist_ok=True)
    pngio.write_png(os.path.join(out_dir, "ref.png"), W, H,
                    render({"theta_deg": 0.0, "t": (0.0, 0.0)}))
    pngio.write_png(os.path.join(out_dir, "sample_global.png"), W, H,
                    render(GLOBAL))
    pngio.write_png(os.path.join(out_dir, "sample_single.png"), W, H,
                    render(SINGLE))
    occ = dict(OCCLUDED)
    occ["occlude_pos"] = OCCLUDED_POS_INDEX
    pngio.write_png(os.path.join(out_dir, "sample_occluded.png"), W, H,
                    render(occ))
    pngio.write_png(os.path.join(out_dir, "sample_outlier.png"), W, H,
                    render(OUTLIER))
    expected = {
        "dpi": 300,
        "positions": POSITIONS,
        "global": {"theta_deg": GLOBAL["theta_deg"], "t": list(GLOBAL["t"])},
        "single": {"t": list(SINGLE["t"]),
                   "magenta_extra": list(SINGLE["extra"]["magenta"])},
        "occluded": {"t": list(SINGLE["t"]),
                     "magenta_extra": list(SINGLE["extra"]["magenta"]),
                     "occluded_pos_index": OCCLUDED_POS_INDEX},
        "outlier": {"theta_deg": OUTLIER["theta_deg"], "t": list(OUTLIER["t"]),
                    "cyan_extra_pos_index": OUTLIER["extra_only_pos"],
                    "cyan_extra": [30.0, 0.0]},
    }
    with open(os.path.join(out_dir, "expected.json"), "w", encoding="utf-8") as f:
        json.dump(expected, f, ensure_ascii=False, indent=2)
    return expected
