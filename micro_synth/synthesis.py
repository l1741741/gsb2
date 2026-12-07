"""多帧位移合成核心。

流程严格分两层，二者在输出中分开标记、绝不混为一谈：

1. 直接采样层：每张输入图 ROI 内、且中心严格落在输出网格上的像素，
   按 geometry 中的固定映射投到 2H×2W 输出格。每个输出格独立累积，
   逐轴（水平/竖直）统计直接采样支持数——同一水平偏移的图不会被
   记成在竖直方向也提供了支持。
2. 邻域借值层：没有任何直接样本的输出格，先沿行做线性插值，再沿
   列补剩余空缺；整行/边缘无样本时按最近邻域夹持。这些格子统一
   打插值标记，与直接采样格视觉区分。

两张图在同一输出格的取值差超过阈值时，可按策略降权或只打存疑标记，
并把分歧（哪几张图、哪个输出位置、各自取值）记录到结构化报告。
ROI 之外的像素在累积阶段即被跳过，不会以黑色样本进入任何统计。
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

from . import geometry

#: 分歧处理策略
POLICIES = ("downweight", "mark_only")

#: 邻域借值标记：0=直接采样；1=行内线性插值；2=列向线性插值；
#: 3=边缘最近邻夹持；4=整帧无任何样本
FILL_DIRECT, FILL_H_INTERP, FILL_V_INTERP, FILL_EDGE, FILL_EMPTY = range(5)
FILL_LABELS = {
    FILL_DIRECT: "direct",
    FILL_H_INTERP: "h_interpolation",
    FILL_V_INTERP: "v_interpolation",
    FILL_EDGE: "edge_clamp",
    FILL_EMPTY: "no_sample",
}


@dataclass
class ImageRecord:
    """单张输入图的解析结果与逐图使用统计。"""

    index: int
    name: str
    path: str
    dx: float
    dy: float
    qx: int
    qy: int
    roi: Dict[str, int]
    image: List[List[int]]
    # ---- 运行期统计（逐图）----
    roi_pixels: int = 0
    samples_used: int = 0          # ROI 内且落在输出框内、参与累积的像素
    samples_off_frame: int = 0     # ROI 内但投到 2H×2W 框外的像素
    weighted_samples: float = 0.0  # 实际计入合成的权重和
    disagreement_hits: int = 0     # 该图取值卷入分歧的样本数

    @property
    def h_phase(self) -> int:
        """水平半像素相位（qx 奇偶）。"""
        return self.qx & 1

    @property
    def v_phase(self) -> int:
        """竖直半像素相位（qy 奇偶）。"""
        return self.qy & 1


@dataclass
class Disagreement:
    """同一输出格上两个直接样本取值超阈值的记录。"""

    R: int
    C: int
    x: float
    y: float
    value_a: float
    image_a: str
    value_b: float
    image_b: str
    diff: float
    threshold: float

    def as_dict(self) -> dict:
        return {
            "output_row": self.R,
            "output_col": self.C,
            "scene_x": self.x,
            "scene_y": self.y,
            "image_a": self.image_a,
            "value_a": self.value_a,
            "image_b": self.image_b,
            "value_b": self.value_b,
            "abs_diff": self.diff,
            "threshold": self.threshold,
        }


@dataclass
class Accumulator:
    """2H×2W 输出格上的全部累积状态。"""

    H: int
    W: int
    # values[R][C]: [(image_index, value, weight), ...]
    values: List[List[List[Tuple[int, float, float]]]]
    # 二维直接采样支持数（命中该格的图数）
    support2d: List[List[int]]
    # 逐轴支持：support_h[R][C] 为该列的水平相位命中图数（按行广播），
    # support_v[R][C] 为该行的竖直相位命中图数（按列广播）
    support_h: List[List[int]]
    support_v: List[List[int]]
    fill_flags: List[List[int]]
    disagreements: List[Disagreement] = field(default_factory=list)
    suspect_cells: set = field(default_factory=set)  # (R, C)

    @property
    def out_h(self) -> int:
        return geometry.SCALE * self.H

    @property
    def out_w(self) -> int:
        return geometry.SCALE * self.W


def build_records(job: dict, image_loader) -> List[ImageRecord]:
    """根据作业配置（位移表）解析输入图，返回 ImageRecord 列表。

    ``image_loader(path) -> (image, H, W)`` 由调用方注入（测试时可
    用内存数据替代磁盘 PNG）。所有图必须与首图同尺寸。
    """
    entries = job["images"]
    if not entries:
        raise ValueError("位移表 images 为空")
    records: List[ImageRecord] = []
    H = W = None
    for i, ent in enumerate(entries):
        dx, dy = float(ent["dx"]), float(ent["dy"])
        qx, qy = geometry.quantize_half_grid(dx, dy)
        image, h, w = image_loader(ent["path"])
        if _is_rgb(image):
            raise ValueError(f"输入图 {ent['path']} 为彩色图，合成只接受线性灰度 PNG")
        if H is None:
            H, W = h, w
        elif (h, w) != (H, W):
            raise ValueError(
                f"输入图 {ent['path']} 尺寸 {h}x{w} 与首图 {H}x{W} 不一致"
            )
        roi = geometry.normalize_roi(ent.get("roi"), h, w)
        records.append(
            ImageRecord(
                index=i,
                name=str(ent.get("name", f"image_{i}")),
                path=ent["path"],
                dx=dx,
                dy=dy,
                qx=qx,
                qy=qy,
                roi=roi,
                image=image,
            )
        )
    return records


def _is_rgb(image) -> bool:
    return isinstance(image[0][0], tuple)


def accumulate(
    records: Sequence[ImageRecord],
    H: int,
    W: int,
    threshold: float,
    policy: str,
) -> Accumulator:
    """执行直接采样投送、逐轴支持统计与分歧检测。

    threshold: 同格两直接样本灰度差超过它即记分歧；
    policy: "downweight"（默认，分歧样本权重折半）或 "mark_only"。
    """
    if policy not in POLICIES:
        raise ValueError(f"未知分歧策略 {policy!r}，可选 {POLICIES}")
    OH, OW = geometry.SCALE * H, geometry.SCALE * W
    acc = Accumulator(
        H=H,
        W=W,
        values=[[[] for _ in range(OW)] for _ in range(OH)],
        support2d=[[0] * OW for _ in range(OH)],
        support_h=[[0] * OW for _ in range(OH)],
        support_v=[[0] * OW for _ in range(OH)],
        fill_flags=[[FILL_EMPTY] * OW for _ in range(OH)],
    )

    # ---- 投送：ROI 内像素 → 输出格（ROI 外直接跳过，不产生黑样本）----
    for rec in records:
        rec.roi_pixels = (rec.roi["r1"] - rec.roi["r0"]) * (rec.roi["c1"] - rec.roi["c0"])
        for r in range(rec.roi["r0"], rec.roi["r1"]):
            for c in range(rec.roi["c0"], rec.roi["c1"]):
                R, C = geometry.output_index(r, c, rec.qx, rec.qy)
                if not (0 <= R < OH and 0 <= C < OW):
                    rec.samples_off_frame += 1
                    continue
                acc.values[R][C].append((rec.index, float(rec.image[r][c]), 1.0))
                rec.samples_used += 1

    # ---- 逐格支持数与逐轴支持（按 x/y 命中独立统计）----
    # 二维支持数：实际投进该输出格的直接样本数（严格、按格）。
    # 逐轴支持按「相位贡献能力」统计，与另一轴解耦：
    #   support_h[R][C] = x 半像素相位与 C 奇偶一致、且水平 ROI 非空的图数
    #   support_v[R][C] = y 半像素相位与 R 奇偶一致、且竖直 ROI 非空的图数
    # 因此水平偏移相同（qx 相同）的图只会增加对应相位列的水平支持，
    # 绝不会被记成在竖直方向也提供了直接采样。
    for R in range(OH):
        for C in range(OW):
            n_h = n_v = 0
            for rec in records:
                if rec.h_phase == (C & 1) and rec.roi["c1"] > rec.roi["c0"]:
                    n_h += 1
                if rec.v_phase == (R & 1) and rec.roi["r1"] > rec.roi["r0"]:
                    n_v += 1
            acc.support_h[R][C] = n_h
            acc.support_v[R][C] = n_v
            acc.support2d[R][C] = len(acc.values[R][C])

    # ---- 分歧检测与降权 ----
    name_of = {rec.index: rec.name for rec in records}
    disagree_count: Dict[int, int] = {rec.index: 0 for rec in records}
    for R in range(OH):
        for C in range(OW):
            samples = acc.values[R][C]
            if len(samples) < 2:
                continue
            flagged_idx = set()       # 卷入至少一次超阈值分歧的图（报告用）
            for a in range(len(samples)):
                for b in range(a + 1, len(samples)):
                    ia, va, _ = samples[a]
                    ib, vb, _ = samples[b]
                    diff = abs(va - vb)
                    if diff > threshold:
                        x, y = geometry.output_center_xy(R, C)
                        acc.disagreements.append(
                            Disagreement(
                                R=R, C=C, x=x, y=y,
                                value_a=va, image_a=name_of[ia],
                                value_b=vb, image_b=name_of[ib],
                                diff=diff, threshold=threshold,
                            )
                        )
                        flagged_idx.add(ia)
                        flagged_idx.add(ib)
            if not flagged_idx:
                continue
            acc.suspect_cells.add((R, C))
            for idx in flagged_idx:
                disagree_count[idx] += 1
            if policy != "downweight":
                continue
            # 以该格中位数为稳健参考，只降权偏离中位数超阈值的离群样本，
            # 彼此一致的多数样本保持权重 1、不被连坐。两样本僵持（无第三方
            # 仲裁）时双方到中位数距离相等且都超阈，会被等权降权——合成器
            # 不擅自选边，存疑事实由 disagreement_hits 与分歧报告完整保留。
            values_sorted = sorted(v for _i, v, _w in samples)
            mid = len(values_sorted) // 2
            median = (values_sorted[mid] if len(values_sorted) % 2
                      else 0.5 * (values_sorted[mid - 1] + values_sorted[mid]))
            reweighted = []
            for (idx, v, w) in samples:
                if idx in flagged_idx and abs(v - median) > threshold:
                    reweighted.append((idx, v, max(0.01, 0.5 * w)))
                else:
                    reweighted.append((idx, v, w))
            acc.values[R][C] = reweighted
    for rec in records:
        rec.disagreement_hits = disagree_count[rec.index]
        rec.weighted_samples = sum(
            w for row in acc.values for cell in row for (idx, _v, w) in cell if idx == rec.index
        )
    return acc


# --------------------------------------------------------------------- #
# 邻域借值填充
# --------------------------------------------------------------------- #

def _weighted_value(samples: Sequence[Tuple[int, float, float]]) -> float:
    total_w = sum(w for _i, _v, w in samples)
    return sum(v * w for _i, v, w in samples) / total_w


def fill_interpolation(acc: Accumulator) -> List[List[float]]:
    """按行→列顺序用邻域借值填补无直接样本的格子，并写 fill_flags。

    返回合成灰度（浮点 0..255）。直接采样格用加权均值；插值格按
    行内线性、列向线性、边缘夹持的优先级补值。
    """
    OH, OW = acc.out_h, acc.out_w
    grid: List[List[Optional[float]]] = [[None] * OW for _ in range(OH)]
    for R in range(OH):
        for C in range(OW):
            if acc.values[R][C]:
                grid[R][C] = _weighted_value(acc.values[R][C])
                acc.fill_flags[R][C] = FILL_DIRECT

    # 第一遍：每行内部按已知格做分段线性插值，行首/行尾空缺先留空
    for R in range(OH):
        known = [C for C in range(OW) if grid[R][C] is not None]
        if not known:
            continue
        first, last = known[0], known[-1]
        for C in range(first, last + 1):
            if grid[R][C] is not None:
                continue
            lo = max(k for k in known if k < C)
            hi = min(k for k in known if k > C)
            t = (C - lo) / (hi - lo)
            grid[R][C] = grid[R][lo] * (1 - t) + grid[R][hi] * t
            acc.fill_flags[R][C] = FILL_H_INTERP
        for C in list(range(0, first)) + list(range(last + 1, OW)):
            grid[R][C] = grid[R][first] if C < first else grid[R][last]
            acc.fill_flags[R][C] = FILL_EDGE

    # 第二遍：整行为空的格子，沿列在相邻已知行间线性插值
    for R in range(OH):
        if all(grid[R][C] is not None for C in range(OW)):
            continue
        known_rows = [r for r in range(OH) if grid[r][0] is not None]
        if not known_rows:
            continue  # 整帧无样本，留给 FILL_EMPTY
        for C in range(OW):
            if grid[R][C] is not None:
                continue
            above = [r for r in known_rows if r < R]
            below = [r for r in known_rows if r > R]
            if above and below:
                lo, hi = max(above), min(below)
                t = (R - lo) / (hi - lo)
                grid[R][C] = grid[lo][C] * (1 - t) + grid[hi][C] * t
                acc.fill_flags[R][C] = FILL_V_INTERP
            else:
                ref = max(above) if above else min(below)
                grid[R][C] = grid[ref][C]
                acc.fill_flags[R][C] = FILL_EDGE

    # 兜底：整帧无任何样本（正常作业不会出现）
    for R in range(OH):
        for C in range(OW):
            if grid[R][C] is None:
                grid[R][C] = 0.0
                acc.fill_flags[R][C] = FILL_EMPTY

    return [[float(v) for v in row] for row in grid]


# --------------------------------------------------------------------- #
# 普通单图两倍放大（对照基线，标准双线性）
# --------------------------------------------------------------------- #

def bilinear_upscale2x(image: Sequence[Sequence[int]]) -> List[List[float]]:
    """单张灰度图做标准双线性两倍放大。

    输出像素中心仍按 geometry 约定映射（输出 (R,C) 中心 = 场景
    (C/2, R/2)）。在该网格上做双线性，越界坐标夹持到边缘，因此
    边缘输出格退化为最近邻/边缘值。
    """
    H, W = len(image), len(image[0])
    OH, OW = geometry.SCALE * H, geometry.SCALE * W
    out = [[0.0] * OW for _ in range(OH)]
    for R in range(OH):
        y = R / geometry.SCALE
        r0 = math.floor(y)
        ry = y - r0
        r1 = min(H - 1, r0 + 1)
        r0 = min(H - 1, max(0, r0))
        for C in range(OW):
            x = C / geometry.SCALE
            c0 = math.floor(x)
            rx = x - c0
            c1 = min(W - 1, c0 + 1)
            c0 = min(W - 1, max(0, c0))
            v00 = image[r0][c0]
            v01 = image[r0][c1]
            v10 = image[r1][c0]
            v11 = image[r1][c1]
            top = v00 * (1 - rx) + v01 * rx
            bot = v10 * (1 - rx) + v11 * rx
            out[R][C] = top * (1 - ry) + bot * ry
    return out


def round_u8(grid: Sequence[Sequence[float]]) -> List[List[int]]:
    """浮点灰度表四舍五入到 8 位整数并夹取。"""
    return [[max(0, min(255, int(round(v)))) for v in row] for row in grid]
