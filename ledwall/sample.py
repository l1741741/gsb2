"""自带测试素材：按方向着色的数字短片 + 不对称布板例。

短片 64x48 @ 10fps 共 30 帧，rgb24 无损 AVI，包含：
- 整帧四角四种颜色像素（检查源画面朝向）
- 每块板源裁剪区四角的 2x2 不同颜色（旋转后角点跑到错误位置即可看出）
- 逐帧移动、跨过板缝的竖线（检查扫线方向与链上顺序）
- 沿矩形路径运动、按运动方向着色的大数字（检查翻向）
- 高亮度色块（用于验证逐链亮度上限统计；GRB 链还能看出颜色序）
"""

import json
import os

from .ffmpeg import write_rgb24_avi

WIDTH, HEIGHT, FPS, FRAME_COUNT = 64, 48, 10, 30
BG = (12, 16, 24)

FONT = {
    "0": ("111", "101", "101", "101", "111"),
    "1": ("010", "110", "010", "010", "111"),
    "2": ("111", "001", "111", "100", "111"),
    "3": ("111", "001", "111", "001", "111"),
    "4": ("101", "101", "111", "001", "001"),
    "5": ("111", "100", "111", "001", "111"),
    "6": ("111", "100", "111", "101", "111"),
    "7": ("111", "001", "010", "010", "010"),
    "8": ("111", "101", "111", "101", "111"),
    "9": ("111", "101", "111", "001", "111"),
}

# 运动方向 -> 颜色（东青、南黄、西红、北绿）
DIR_COLORS = {
    "E": (0, 220, 220),
    "S": (230, 220, 0),
    "W": (230, 60, 60),
    "N": (60, 230, 90),
}

# 整帧四角标记
CORNER_COLORS = {
    (0, 0): (255, 255, 255),        # 左上 白
    (WIDTH - 1, 0): (255, 0, 0),    # 右上 红
    (0, HEIGHT - 1): (0, 255, 0),   # 左下 绿
    (WIDTH - 1, HEIGHT - 1): (0, 0, 255),  # 右下 蓝
}


def sample_layout():
    """不对称布板：六种旋转/首像素/扫描组合，两条链，含多处空缺。

    墙面 48x24，板原生 16x8；旋转 90/270 后足迹为 8x16。
    铺法（ deliberately 不对称，留有空缺带）：
      P0 (0,0)   r0    足迹 16x8  链A
      P1 (16,0)  r90   足迹 8x16  链A
      P2 (24,0)  r180  足迹 16x8  链A
      P3 (40,0)  r270  足迹 8x16  链A
      P4 (0,8)   r180  足迹 16x8  链B
      P5 (24,8)  r90   足迹 8x16  链B
    """
    def panel(pid, x, y, sx, sy, rot, first, scan, chain, pos, rx="RC-A"):
        return {
            "id": pid, "x": x, "y": y, "sx": sx, "sy": sy,
            "panel_width": 16, "panel_height": 8,
            "rotation": rot, "first_pixel": first, "scan": scan,
            "chain": chain, "chain_position": pos, "receiver": rx,
        }

    return {
        "wall_width": 48,
        "wall_height": 24,
        "source_size": {"width": WIDTH, "height": HEIGHT},
        "chains": [
            {"id": "A", "brightness_max": 255, "color_order": "RGB"},
            {"id": "B", "brightness_max": 120, "color_order": "GRB"},
        ],
        "receiver_order": ["RC-A", "RC-B"],
        "panels": [
            panel("P0", 0, 0, 0, 0, 0, "top-left", "raster", "A", 1),
            panel("P1", 16, 0, 16, 0, 90, "top-right", "serpentine", "A", 2),
            panel("P2", 24, 0, 32, 0, 180, "bottom-right", "raster", "A", 3),
            panel("P3", 40, 0, 48, 0, 270, "bottom-left", "serpentine", "A", 4),
            panel("P4", 0, 8, 0, 24, 180, "bottom-left", "serpentine", "B", 1, "RC-B"),
            panel("P5", 24, 8, 16, 24, 90, "top-left", "raster", "B", 2, "RC-B"),
        ],
    }


def invalid_layout():
    """带重复占位、越界、链上序号冲突的错误布板例（用于演示校验）。"""
    layout = sample_layout()
    layout["panels"].append(
        {"id": "P-bad1", "x": 10, "y": 10, "sx": 32, "sy": 24,
         "panel_width": 16, "panel_height": 8, "rotation": 0,
         "first_pixel": "top-left", "scan": "raster",
         "chain": "B", "chain_position": 1, "receiver": "RC-B"}  # 与 P4 序号冲突且重复占位
    )
    layout["panels"].append(
        {"id": "P-bad2", "x": 40, "y": 20, "sx": 32, "sy": 24,
         "panel_width": 16, "panel_height": 8, "rotation": 0,
         "first_pixel": "top-left", "scan": "raster",
         "chain": "A", "chain_position": 9, "receiver": "RC-A"}  # 越出 48x24 墙面
    )
    return layout


def _set_px(buf, x, y, color):
    if 0 <= x < WIDTH and 0 <= y < HEIGHT:
        off = (y * WIDTH + x) * 3
        buf[off], buf[off + 1], buf[off + 2] = color


def _digit_path(frame_index):
    """数字沿矩形顺时针路径运动，返回 (数字字符, x, y, 方向)。"""
    ch = str(frame_index % 10)
    t = frame_index
    if t < 20:          # 向东，x: 2..40，y=1 在 P0..P3 上排铺板带内
        return ch, 2 + t * 2, 1, "E"
    if t < 26:          # 向南，沿 P3 足迹下行，y: 2..12
        return ch, 40, 2 + (t - 20) * 2, "S"
    if t < 30:          # 向西，在 P5 板内（墙面 x24..31, y8..23）回程
        return ch, 30 - (t - 26) * 2, 14, "W"
    return ch, 24, 14, "W"


def render_frame(frame_index, layout):
    buf = bytearray(BG) * (WIDTH * HEIGHT)

    # 1) 整帧四角单色像素
    for (x, y), color in CORNER_COLORS.items():
        _set_px(buf, x, y, color)

    # 2) 每块板源裁剪区四角的 2x2 角点（颜色按角固定，旋转装错即可见）
    corner_palette = [
        (255, 255, 255), (255, 0, 255),
        (0, 255, 255), (255, 170, 0),
    ]
    for p in layout["panels"]:
        sx, sy, pw, ph = p["sx"], p["sy"], p["panel_width"], p["panel_height"]
        spots = [
            (0, 0), (pw - 2, 0), (0, ph - 2), (pw - 2, ph - 2),
        ]
        for (dx, dy), color in zip(spots, corner_palette):
            for ox in range(2):
                for oy in range(2):
                    _set_px(buf, sx + dx + ox, sy + dy + oy, color)

    # 3) 跨板缝移动竖线：源 y=3..10 的白线上排 P0->P1->P2->P3 逐板穿过，
    #    扫过四个源裁剪缝（x=16/32/48），链顺序与首像素方向接错即可见
    line_x = frame_index * 2 % (WIDTH + 4) - 2
    for y in range(3, 11):
        _set_px(buf, line_x, y, (240, 240, 240))
        _set_px(buf, line_x + 1, y, (240, 240, 240))

    # 4) 沿路径运动、按方向着色的 3x5 数字（1:1 像素）
    ch, dx0, dy0, direction = _digit_path(frame_index)
    color = DIR_COLORS[direction]
    for row, bits in enumerate(FONT[ch]):
        for col, bit in enumerate(bits):
            if bit == "1":
                _set_px(buf, dx0 + col, dy0 + row, color)

    # 5) 高亮度色块：P5 源裁剪区 (16,24,16x8) 内的 4x4 纯白，
    #    链 B cap=120 必然逐帧超限，且 GRB 会让它在字节里变成 (G,R,B)
    for x in range(28, 32):
        for y in range(28, 32):
            _set_px(buf, x, y, (255, 255, 255))
    return bytes(buf)


def generate(out_dir):
    os.makedirs(out_dir, exist_ok=True)
    layout = sample_layout()
    video_path = os.path.join(out_dir, "sample.avi")
    frames = [render_frame(i, layout) for i in range(FRAME_COUNT)]
    write_rgb24_avi(video_path, frames, WIDTH, HEIGHT, FPS)

    layout_path = os.path.join(out_dir, "sample_layout.json")
    with open(layout_path, "w", encoding="utf-8") as f:
        json.dump(layout, f, ensure_ascii=False, indent=2)

    invalid_path = os.path.join(out_dir, "sample_layout_invalid.json")
    with open(invalid_path, "w", encoding="utf-8") as f:
        json.dump(invalid_layout(), f, ensure_ascii=False, indent=2)

    return {
        "video": video_path,
        "layout": layout_path,
        "invalid_layout": invalid_path,
        "width": WIDTH,
        "height": HEIGHT,
        "fps": FPS,
        "frames": FRAME_COUNT,
    }
