"""合成测试样片生成(确定性, ffv1 无损)。

场景(单眼坐标, 320x240):
* 天空: 轻微竖向渐变, 几乎无横向纹理;
* 远墙 far:   矩形 (170,24)-(296,84),  24px 棋盘格, 视差 -2px;
* 近块 near:  矩形 (28,120)-(128,200), 16px 棋盘格, 视差 -8px;
* 地面: 水平条纹(提供额外散布纹理), 视差 -3px;
* 颗粒: 按 (x,y) 种子生成的静态 ±4 LCG 颗粒, 仅纹理区, 帧间不动。

两个样片(12fps, 各 24 帧):
1. sample_eye_swap.mkv: 前 12 帧正常眼序, 后 12 帧左右眼整体互换
   (互换后近物 dx 由 -8 翻为 +8, 眼序诊断应报 swapped)。
2. sample_vertical.mkv: 前 12 帧右眼整体上移 3px(dy=-3, 模拟一眼地平线
   被抬高), 视差不变; 后 12 帧为无纹理纯渐变镜头(测量应失败并留空)。

所有平移均为整数像素最近邻, ffv1 数学无损, 对应点偏差可直接按
本文件常量核算, 测试据此断言。
"""

from __future__ import annotations

import json
import os

from .ffmpeg_io import encode_sbs_video

W, H, FPS = 320, 240, 12
N_FRAMES = 24
GRAIN_AMP = 4

NEAR_BOX = (28, 120, 100, 80)          # x, y, w, h
FAR_BOX = (170, 24, 126, 60)
DISP_NEAR = -8
DISP_FAR = -2
DISP_FLOOR = -3
R_EYE_VOFFSET_GOOD = -3                # 样片2前段: 右眼上移 3px

NEAR_SIGN = "-"                        # 正常眼序下近物 dx=rx-lx 为负


def _lcg(seed: int) -> int:
    """确定性伪随机整数(全范围内), 颗粒与时间无关只取决于坐标种子。"""
    state = (seed * 1103515245 + 12345) & 0x7fffffff
    return state


def _grain(x: int, y: int) -> int:
    v = _lcg((x * 73856093) ^ (y * 19349663))
    return (v % (2 * GRAIN_AMP + 1)) - GRAIN_AMP


def _blob(x: int, y: int, cx: int, cy: int, radius: int,
          strength: int) -> int:
    """确定性圆斑亮度增量(保留用于少量醒目大斑)。"""
    d2 = (x - cx) * (x - cx) + (y - cy) * (y - cy)
    if d2 >= radius * radius:
        return 0
    return strength * (radius * radius - d2) // (radius * radius)


# 低通空间噪声: 6px 网格上的确定性随机高度, 双线性插值,
# 使任意 9x9 窗口都含位置唯一的连续纹理, 消除棋盘格周期歧义。
_NOISE_CELL = 6
_NOISE_GRID_W = W // _NOISE_CELL + 2
_NOISE_GRID_H = H // _NOISE_CELL + 2
_NOISE_GRID: list[int] = []


def _build_noise_grid() -> list[int]:
    grid = []
    state = 777
    for _ in range(_NOISE_GRID_W * _NOISE_GRID_H):
        state = _lcg(state ^ 0x9e3779b9)
        grid.append((state % 57) - 28)  # -28..+28
    return grid


_NOISE_GRID = _build_noise_grid()


def _noise_field(x: int, y: int) -> float:
    gx = x / _NOISE_CELL
    gy = y / _NOISE_CELL
    x0, y0 = int(gx), int(gy)
    fx, fy = gx - x0, gy - y0

    def _at(ix: int, iy: int) -> int:
        return _NOISE_GRID[iy * _NOISE_GRID_W + ix]

    v00, v10 = _at(x0, y0), _at(x0 + 1, y0)
    v01, v11 = _at(x0, y0 + 1), _at(x0 + 1, y0 + 1)
    top = v00 * (1 - fx) + v10 * fx
    bot = v01 * (1 - fx) + v11 * fx
    return top * (1 - fy) + bot * fy


# 每个纹理块内固定的少量醒目大斑(坐标种子确定, 帧间静止)。
def _blobs_for(x0: int, y0: int, w: int, h: int,
               seed: int, count: int = 5) -> list[tuple[int, int, int, int]]:
    blobs = []
    state = seed
    for i in range(count):
        state = _lcg(state ^ (i * 2654435761 & 0x7fffffff))
        cx = x0 + 8 + state % max(1, w - 16)
        state = _lcg(state ^ 0x5bd1e995)
        cy = y0 + 8 + state % max(1, h - 16)
        state = _lcg(state ^ 0x14057b7)
        radius = 6 + state % 8
        state = _lcg(state ^ 0x27d4eb2f)
        strength = -50 + state % 100
        blobs.append((cx, cy, radius, strength))
    return blobs


_NEAR_BLOBS = _blobs_for(*NEAR_BOX, seed=101)
_FAR_BLOBS = _blobs_for(*FAR_BOX, seed=202)
_FLOOR_BLOBS = _blobs_for(0, 210, W, H - 210, seed=303, count=10)


def _base_pixel(x: int, y: int) -> tuple[tuple[int, int, int], bool]:
    """无位移场景在 (x,y) 的底色(含云斑); 落在背景天空返回渐变值。"""
    nx, ny, nw, nh = NEAR_BOX
    fx, fy, fw, fh = FAR_BOX
    if nx <= x < nx + nw and ny <= y < ny + nh:
        # 近块 16px 棋盘格 + 铺满的低通噪声 + 少量大斑。
        dark = ((x // 16) + (y // 16)) % 2 == 0
        r, g, b = (40, 90, 110) if dark else (210, 200, 170)
        blob = (sum(_blob(x, y, *spec) for spec in _NEAR_BLOBS)
                + _noise_field(x, y))
    elif fx <= x < fx + fw and fy <= y < fy + fh:
        # 远墙 24px 棋盘格 + 低通噪声 + 大斑。
        dark = ((x // 24) + (y // 24)) % 2 == 0
        r, g, b = (120, 130, 150) if dark else (190, 180, 140)
        blob = (sum(_blob(x, y, *spec) for spec in _FAR_BLOBS)
                + _noise_field(x, y))
    elif y >= 210:
        # 地面水平条纹 + 低通噪声 + 大斑。
        band = (y // 10) % 2
        r, g, b = (90, 70, 50) if band else (120, 95, 65)
        blob = (sum(_blob(x, y, *spec) for spec in _FLOOR_BLOBS)
                + _noise_field(x, y))
    else:
        # 天空竖向渐变(无纹理)。
        v = 150 + y // 4
        return (v, v, min(255, v + 12)), False
    blob = int(round(blob))
    r = max(0, min(255, r + blob))
    g = max(0, min(255, g + blob))
    b = max(0, min(255, b + blob))
    return (r, g, b), True


def render_eye(offset_x: int, offset_y: int, textureless: bool
               ) -> bytearray:
    """渲染无纹理渐变镜头(纹理镜头由 render_scene 按层视差渲染)。"""
    buf = bytearray(W * H * 3)
    if textureless:
        # 无纹理镜头: 仅竖向平滑渐变, 全图结构张量趋近 0。
        for y in range(H):
            v = 140 + y // 3
            row = bytearray([v, v, min(255, v + 10)]) * W
            buf[y * W * 3:(y + 1) * W * 3] = row
        return buf

    for y in range(H):
        for x in range(W):
            src_x, src_y = x - offset_x, y - offset_y
            if 0 <= src_x < W and 0 <= src_y < H:
                (r, g, b), textured = _base_pixel(src_x, src_y)
                if textured:
                    d = _grain(src_x, src_y)
                    r = max(0, min(255, r + d))
                    g = max(0, min(255, g + d))
                    b = max(0, min(255, b + d))
            else:
                r, g, b = 20, 20, 24  # 位移露出的边缘
            i = (y * W + x) * 3
            buf[i], buf[i + 1], buf[i + 2] = r, g, b
    return buf


def _sbs_frame(left: bytearray, right: bytearray) -> bytearray:
    """组成真正的左右并排帧: 每行 = 左眼行(W*3) 紧接 右眼行(W*3)。

    不能直接拼两个整眼缓冲(那会变成全左眼+全右眼的流式布局,
    ffmpeg 按 2W 行宽解释时画面完全错位)。
    """
    row_bytes = W * 3
    frame = bytearray(2 * W * H * 3)
    for y in range(H):
        src = y * row_bytes
        dst = y * 2 * row_bytes
        frame[dst:dst + row_bytes] = left[src:src + row_bytes]
        frame[dst + row_bytes:dst + 2 * row_bytes] = \
            right[src:src + row_bytes]
    return frame


def make_clip_swap(path: str) -> None:
    def frames():
        for f in range(N_FRAMES):
            swap = f >= N_FRAMES // 2
            left = render_scene("L", swap, 0, False)
            right = render_scene("R", swap, 0, False)
            yield _sbs_frame(left, right)
    encode_sbs_video(path, 2 * W, H, FPS, frames())


def _layer_at(x: int, y: int) -> int:
    """源坐标所属深度层的视差值(决定该层整体平移量)。"""
    nx, ny, nw, nh = NEAR_BOX
    fx, fy, fw, fh = FAR_BOX
    if nx <= x < nx + nw and ny <= y < ny + nh:
        return DISP_NEAR
    if fx <= x < fx + fw and fy <= y < fy + fh:
        return DISP_FAR
    if y >= 210:
        return DISP_FLOOR
    return 0


_BASE_CACHE: dict[int, bytearray] = {}


def _base_scene() -> bytearray:
    """基准(左眼)场景, 含棋盘、低通噪声、大斑与静态颗粒, 只构建一次。"""
    if "scene" in _BASE_CACHE:
        return _BASE_CACHE["scene"]
    buf = bytearray(W * H * 3)
    for y in range(H):
        for x in range(W):
            (r, g, b), textured = _base_pixel(x, y)
            if textured:
                d = _grain(x, y)
                r = max(0, min(255, r + d))
                g = max(0, min(255, g + d))
                b = max(0, min(255, b + d))
            i = (y * W + x) * 3
            buf[i], buf[i + 1], buf[i + 2] = r, g, b
    _BASE_CACHE["scene"] = buf
    return buf


def render_scene(eye: str, swap: bool, r_voffset: int,
                 textureless: bool) -> bytearray:
    """渲染一只眼。

    物理右眼把基准场景按各层视差整体平移: 目的 (x,y) 从源
    (x - layer_disp, y - r_voffset) 采样, 层归属按源坐标判定,
    因此块内每个像素都带上该层完整视差。swap 时交换两眼视角。
    """
    physical_right = (eye == "R") ^ swap
    if textureless:
        return render_eye(0, 0, True)

    base = _base_scene()
    buf = bytearray(W * H * 3)
    edge = bytes((20, 20, 24))
    for y in range(H):
        for x in range(W):
            if physical_right:
                # 负视差层在右眼画面中向左平移: R(x)=base(x+|disp|),
                # 即 src_x = x - disp(disp 本身为负)。层归属按源坐标,
                # 块远大于视差, 探测坐标与源坐标同层。
                probe_y = y - r_voffset
                disp = _layer_at(x, probe_y)
                src_x, src_y = x - disp, y - r_voffset
            else:
                src_x, src_y = x, y
            i = (y * W + x) * 3
            if 0 <= src_x < W and 0 <= src_y < H:
                si = (src_y * W + src_x) * 3
                buf[i:i + 3] = base[si:si + 3]
            else:
                buf[i:i + 3] = edge
    return buf


def make_clip_swap(path: str) -> None:
    def frames():
        for f in range(N_FRAMES):
            swap = f >= N_FRAMES // 2
            left = render_scene("L", swap, 0, False)
            right = render_scene("R", swap, 0, False)
            yield _sbs_frame(left, right)
    encode_sbs_video(path, 2 * W, H, FPS, frames())


def make_clip_vertical(path: str) -> None:
    def frames():
        for f in range(N_FRAMES):
            textureless = f >= N_FRAMES // 2
            left = render_scene("L", False, 0, textureless)
            right = render_scene("R", False,
                                 R_EYE_VOFFSET_GOOD, textureless)
            yield _sbs_frame(left, right)
    encode_sbs_video(path, 2 * W, H, FPS, frames())


def write_region_file(path: str) -> None:
    spec = {
        "expected_near_sign": NEAR_SIGN,
        "regions": [
            {"name": "near_block", "depth": "near",
             "x": NEAR_BOX[0], "y": NEAR_BOX[1],
             "w": NEAR_BOX[2], "h": NEAR_BOX[3]},
            {"name": "far_wall", "depth": "far",
             "x": FAR_BOX[0], "y": FAR_BOX[1],
             "w": FAR_BOX[2], "h": FAR_BOX[3]},
        ],
        "points": [
            {"x": NEAR_BOX[0] + 40, "y": NEAR_BOX[1] + 40},
            {"x": FAR_BOX[0] + 50, "y": FAR_BOX[1] + 30},
        ],
    }
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(spec, fh, ensure_ascii=False, indent=2)


def generate_all(out_dir: str) -> dict[str, str]:
    os.makedirs(out_dir, exist_ok=True)
    swap_path = os.path.join(out_dir, "sample_eye_swap.mkv")
    vert_path = os.path.join(out_dir, "sample_vertical.mkv")
    region_path = os.path.join(out_dir, "sample_regions.json")
    make_clip_swap(swap_path)
    make_clip_vertical(vert_path)
    write_region_file(region_path)
    return {"swap": swap_path, "vertical": vert_path,
            "regions": region_path}
