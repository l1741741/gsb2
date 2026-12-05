"""面向细划痕/织物纹理的局部补图引擎。

策略（经典优先度 exemplar 补图的工程化实现）：

1. 分析阶段估计明暗分区、笔直分区线、织纹方向与尺度（``analysis.py``）；
2. 源素材池 = 遮罩外全部已知像素；若给了参考框则只允许参考框 ∩ 已知区域；
3. 每次取优先度最高的待补像素（置信度 + 分区线附近加权），以其为中心取
   P×P 目标块，在源池中做带遮罩的块匹配。匹配代价 =
   已知重叠区 RGB SSD（FFT 相关加速）+ 结构引导图 SSD（让跨分区线的块
   优先复制“同样跨过直线”的源块）+ 分区标签代价 + 织纹方向代价；
4. 只把源块中仍为待补的像素写回，遮罩外像素永不触碰；
5. 找不到任何可用源块、或最佳匹配质量低于阈值的位置记入未补遮罩。

多候选通过改变候选块选择与优先度抖动产生，供修图同事返看。
"""
from __future__ import annotations

import math
import time
from dataclasses import dataclass, field
from typing import Callable

import numpy as np
from scipy import ndimage as ndi
from scipy.signal import fftconvolve

from .analysis import PartitionLine, ZoneModel, TextureStats, analyze_scene
from .imaging import Box, clip_box

STATUS_TODO = 0
STATUS_FILLED = 1
STATUS_UNFILLED = 2

CROSS = np.array([[0, 1, 0], [1, 1, 1], [0, 1, 0]], dtype=bool)


@dataclass
class RepairConfig:
    patch_size: int = 0          # 0 = 按织距自动
    candidates: int = 1
    seed: int = 20261206
    w_struct: float = 0.55       # 结构引导（分区线/色调布局）权重
    w_zone: float = 0.10         # 分区标签权重
    w_ori: float = 0.25         # 织纹朝向权重
    max_rgb_mse: float = 0.30   # 归一化 RGB MSE 超过则判为不可靠、记未补
    topk: int = 6               # 多候选时从最优前 K 个里抽样
    line_boost: float = 0.9     # 分区线附近优先度加成
    verbose: bool = False


@dataclass
class ComponentInfo:
    cid: int                    # scipy label id（1..n）
    x0: int
    y0: int
    x1: int                     # 排他
    y1: int
    area: int
    touches: list[str]
    filled_px: int = 0
    unfilled_px: int = 0
    zones: list[int] = field(default_factory=list)
    event_count: int = 0


@dataclass
class FillResult:
    candidate_index: int
    seed: int
    patch_size: int
    rgb: np.ndarray             # uint8 结果
    unfilled: np.ndarray        # bool 未补遮罩
    events: list[tuple]         # (comp_id, qy, qx, total_cost, rgb_mse)
    iterations: int
    elapsed: float
    mean_best_rgb_mse: float


@dataclass
class RepairOutcome:
    results: list[FillResult]
    rgb_input: np.ndarray
    mask: np.ndarray
    components: list[ComponentInfo]
    lines: list[PartitionLine]
    zone_model: ZoneModel
    stats: TextureStats
    pool: np.ndarray
    ref_boxes_used: list[tuple[int, Box]]
    patch_size: int
    analysis: dict


def _corr_valid(image: np.ndarray, kernel: np.ndarray) -> np.ndarray:
    """valid 互相关：``out[y,x] = Σ image[y+i,x+j]*kernel[i,j]``。

    用 FFT 卷积实现（卷积核翻转），float32 下与直接相关误差约 1e-4。
    """
    k = kernel
    if k.ndim == 2 and image.ndim == 2:
        return fftconvolve(
            image.astype(np.float32, copy=False),
            k[::-1, ::-1].astype(np.float32, copy=False),
            mode="valid",
        ).astype(np.float32, copy=False)
    raise ValueError("only 2D correlation supported")


def _ang_diff_deg(a: np.ndarray | float, b: float) -> np.ndarray:
    d = np.abs(np.asarray(a, dtype=np.float32) - b) % 180.0
    return np.minimum(d, 180.0 - d)


def label_components(mask: np.ndarray) -> tuple[np.ndarray, int, list[ComponentInfo]]:
    lab, n = ndi.label(mask, structure=np.ones((3, 3), dtype=int))
    h, w = mask.shape
    comps: list[ComponentInfo] = []
    for cid in range(1, n + 1):
        ys, xs = np.nonzero(lab == cid)
        x0, x1 = int(xs.min()), int(xs.max()) + 1
        y0, y1 = int(ys.min()), int(ys.max()) + 1
        touches = []
        if y0 == 0:
            touches.append("top")
        if y1 == h:
            touches.append("bottom")
        if x0 == 0:
            touches.append("left")
        if x1 == w:
            touches.append("right")
        comps.append(
            ComponentInfo(
                cid=cid, x0=x0, y0=y0, x1=x1, y1=y1,
                area=int(xs.size), touches=touches,
            )
        )
    return lab, n, comps


def build_pool(mask: np.ndarray, refs: list[Box] | None) -> tuple[np.ndarray, list[tuple[int, Box]]]:
    known = ~mask
    if not refs:
        return known.copy(), []
    h, w = mask.shape
    pool = np.zeros_like(known)
    used: list[tuple[int, Box]] = []
    for i, box in enumerate(refs):
        clipped, ok = clip_box(box, w, h)
        if not ok or clipped.w <= 0 or clipped.h <= 0:
            continue
        pool[clipped.y:clipped.y1, clipped.x:clipped.x1] = True
        used.append((i, clipped))
    pool &= known
    return pool, used


def choose_patch_size(stats: TextureStats, cfg: RepairConfig) -> int:
    if cfg.patch_size and cfg.patch_size > 0:
        p = int(cfg.patch_size)
    else:
        periods = [v for v in stats.period_px.values() if v > 0]
        med = float(np.median(periods)) if periods else 8.0
        p = int(round(med * 1.8)) + 1
        p = max(9, min(21, p))
    if p % 2 == 0:
        p += 1
    return p


def _fill_once(
    rgb: np.ndarray,
    mask: np.ndarray,
    lab: np.ndarray,
    pool: np.ndarray,
    zmodel: ZoneModel,
    stats: TextureStats,
    lines: list[PartitionLine],
    P: int,
    cfg: RepairConfig,
    candidate_index: int,
    seed: int,
    progress: Callable[[str], None] | None = None,
) -> FillResult:
    t0 = time.time()
    h, w = mask.shape
    r = P // 2
    hN, wN = h - P + 1, w - P + 1

    canvas = rgb.astype(np.float32, copy=True)
    status = np.where(mask, STATUS_TODO, STATUS_FILLED).astype(np.uint8)
    unfilled = np.zeros((h, w), dtype=bool)
    events: list[tuple] = []
    rgb_mse_log: list[float] = []

    if hN <= 0 or wN <= 0:
        unfilled = mask.copy()
        return FillResult(candidate_index, seed, P, rgb.copy(), unfilled,
                         events, 0, time.time() - t0, 1.0)

    # 源块资格：整个 P×P 都在源池内（积分图判定）
    pf = pool.astype(np.float32)
    integ = np.zeros((h + 1, w + 1), dtype=np.float64)
    integ[1:, 1:] = np.cumsum(np.cumsum(pf, axis=0), axis=1)
    sums = (
        integ[P:h + 1, P:w + 1]
        - integ[0:h - P + 1, P:w + 1]
        - integ[P:h + 1, 0:w - P + 1]
        + integ[0:h - P + 1, 0:w - P + 1]
    )
    src_ok = sums >= P * P - 0.5
    if not src_ok.any():
        # 可用区域连一个完整块都放不下 -> 全部未补
        unfilled = mask.copy()
        return FillResult(candidate_index, seed, P, rgb.copy(), unfilled,
                           events, 0, time.time() - t0, 1.0)

    src_flat = src_ok.reshape(-1)
    n_valid = int(src_flat.sum())

    # 静态代价项的预计算
    guide = zmodel.guide  # (H,W,3)
    guide_sq = (guide * guide).sum(axis=2)
    ones_p = np.ones((P, P), dtype=np.float32)
    gB = _corr_valid(guide_sq, ones_p)
    zone_f = zmodel.zone.astype(np.float32)
    zB = _corr_valid(zone_f * zone_f, ones_p)
    ori_q = stats.orientation_deg[r:r + hN, r:r + wN]

    rng = np.random.default_rng(seed)
    max_iter = int(mask.sum()) + 64
    it = 0
    while True:
        todo = status == STATUS_TODO
        if not todo.any():
            break
        it += 1
        if it > max_iter:
            unfilled |= todo
            status[todo] = STATUS_UNFILLED
            break

        filled_b = status == STATUS_FILLED
        frontier = todo & ndi.binary_dilation(filled_b, structure=CROSS)

        if frontier.any():
            conf = ndi.uniform_filter(
                filled_b.astype(np.float32), size=P, mode="constant", cval=0.0
            )
            line_boost = np.exp(-((zmodel.line_distance) / 1.6) ** 2)
            priority = conf + cfg.line_boost * line_boost
            ys, xs = np.nonzero(frontier)
            scores = priority[ys, xs].astype(np.float64)
            if candidate_index > 0:
                scores = scores + rng.normal(0.0, 0.015, size=scores.shape)
            pick = int(np.argmax(scores))
            py, px = int(ys[pick]), int(xs[pick])
        else:
            # 兜底：离已填充区域最近的待补像素，避免极端掩码下停滞
            dist = ndi.distance_transform_edt(~filled_b)
            ys, xs = np.nonzero(todo)
            pick = int(np.argmin(dist[ys, xs]))
            py, px = int(ys[pick]), int(xs[pick])

        # ---- 提取目标块（边界 reflect 填充）----
        canv_p = np.pad(canvas, ((r, r), (r, r), (0, 0)), mode="reflect")
        filled_p = np.pad(filled_b, ((r, r), (r, r)), mode="edge")
        guide_p = np.pad(guide, ((r, r), (r, r), (0, 0)), mode="reflect")
        zone_p = np.pad(zone_f, ((r, r), (r, r)), mode="reflect")

        cy, cx = py + r, px + r
        T = canv_p[cy - r:cy + r + 1, cx - r:cx + r + 1]
        Vt = filled_p[cy - r:cy + r + 1, cx - r:cx + r + 1].astype(bool)
        Gt = guide_p[cy - r:cy + r + 1, cx - r:cx + r + 1]
        Zt = zone_p[cy - r:cy + r + 1, cx - r:cx + r + 1]
        Ot = float(stats.orientation_deg[py, px])
        n_v = max(int(Vt.sum()), 1)

        # ---- RGB 带遮罩 SSD（相关公式）----
        a_rgb = float((T * T * Vt[..., None]).sum())
        c_rgb_sum = np.zeros((hN, wN), dtype=np.float32)
        for c in range(3):
            kernel = (T[..., c] * Vt).astype(np.float32)
            c_rgb_sum += _corr_valid(canvas[..., c], kernel)
        i2 = (canvas * canvas).sum(axis=2)
        b_rgb = _corr_valid(i2, Vt.astype(np.float32))
        c_rgb = np.clip(
            (a_rgb - 2.0 * c_rgb_sum + b_rgb) / (n_v * 3.0) / (255.0 ** 2),
            0.0, None,
        )

        # ---- 结构引导代价 ----
        g_a = float((Gt * Gt).sum())
        g_c = np.zeros((hN, wN), dtype=np.float32)
        for c in range(3):
            g_c += _corr_valid(guide[..., c], Gt[..., c].astype(np.float32))
        c_str = np.clip(
            (g_a - 2.0 * g_c + gB) / (P * P * 3.0) / (255.0 ** 2), 0.0, None
        )

        # ---- 分区标签代价 ----
        z_a = float((Zt * Zt).sum())
        z_c = _corr_valid(zone_f, Zt.astype(np.float32))
        c_zone = np.clip((z_a - 2.0 * z_c + zB) / (P * P), 0.0, None)

        # ---- 朝向代价（源块中心方向 vs 目标像素方向）----
        ad = _ang_diff_deg(ori_q, Ot)
        c_ori = (ad / 90.0) ** 2

        cost = (
            c_rgb
            + cfg.w_struct * c_str
            + cfg.w_zone * c_zone
            + cfg.w_ori * c_ori
        )
        cost[~src_ok] = np.inf
        cost_flat = cost.reshape(-1)
        rgb_flat = c_rgb.reshape(-1)

        if not np.isfinite(cost_flat).any():
            unfilled |= todo
            status[todo] = STATUS_UNFILLED
            break

        best_i = int(np.argmin(cost_flat))
        best_rgb_mse = float(rgb_flat[best_i])

        # 质量闸门：匹配差到离谱说明源素材不足，记该像素未补
        if best_rgb_mse > cfg.max_rgb_mse:
            status[py, px] = STATUS_UNFILLED
            unfilled[py, px] = True
            rgb_mse_log.append(best_rgb_mse)
            continue

        # 多候选：在前 topk 个可行块里按代价抽样
        chosen_i = best_i
        if candidate_index > 0:
            k = min(cfg.topk, n_valid)
            top_idx = np.argsort(cost_flat, kind="stable")[:k]
            top_cost = cost_flat[top_idx]
            temp = 0.01
            wts = np.exp(-(top_cost - top_cost.min()) / temp)
            wts /= wts.sum()
            chosen_i = int(rng.choice(top_idx, p=wts))

        qy, qx = divmod(chosen_i, wN)
        src_patch = canvas[qy:qy + P, qx:qx + P]
        comp_id = int(lab[py, px]) if lab is not None else 0
        events.append((comp_id, int(qy), int(qx),
                       float(cost_flat[chosen_i]), float(rgb_flat[chosen_i])))
        rgb_mse_log.append(float(rgb_flat[chosen_i]))

        # 只写回仍是待补的像素 -> 遮罩外逐像素不变
        ty0, tx0 = py - r, px - r
        for dy in range(P):
            oy = ty0 + dy
            if oy < 0 or oy >= h:
                continue
            for dx in range(P):
                ox = tx0 + dx
                if ox < 0 or ox >= w:
                    continue
                if status[oy, ox] == STATUS_TODO:
                    canvas[oy, ox] = src_patch[dy, dx]
                    status[oy, ox] = STATUS_FILLED

        if progress and (it % 25 == 0):
            progress(f"  candidate {candidate_index}: iter {it}, "
                     f"todo {int((status == STATUS_TODO).sum())}")

    out = np.clip(canvas, 0, 255).astype(np.uint8)
    mean_mse = float(np.mean(rgb_mse_log)) if rgb_mse_log else 1.0
    return FillResult(
        candidate_index=candidate_index,
        seed=seed,
        patch_size=P,
        rgb=out,
        unfilled=unfilled,
        events=events,
        iterations=it,
        elapsed=time.time() - t0,
        mean_best_rgb_mse=mean_mse,
    )


def repair_image(
    rgb: np.ndarray,
    mask: np.ndarray,
    refs: list[Box] | None = None,
    cfg: RepairConfig | None = None,
    progress: Callable[[str], None] | None = None,
) -> RepairOutcome:
    """对一张 RGB 图执行补图，返回全部候选与分析/报告所需结构。"""
    cfg = cfg or RepairConfig()
    if rgb.shape[:2] != mask.shape:
        raise ValueError("图像与遮罩尺寸不一致")
    if not mask.any():
        raise ValueError("遮罩为空：没有需要修补的像素")

    if progress:
        progress("分析色调分区、分区线与织纹方向/尺度 ...")
    _tone, _known, lines, zone_model, stats = analyze_scene(rgb, mask)
    pool, ref_used = build_pool(mask, refs)
    lab, ncomp, comps = label_components(mask)
    P = choose_patch_size(stats, cfg)

    results: list[FillResult] = []
    for ci in range(max(1, cfg.candidates)):
        seed = cfg.seed + ci * 1009
        if progress:
            progress(f"生成候选 {ci + 1}/{cfg.candidates} (patch={P}, seed={seed}) ...")
        res = _fill_once(
            rgb, mask, lab, pool, zone_model, stats, lines, P,
            cfg, ci, seed, progress,
        )
        results.append(res)

    # 汇总每个连通域的填充/未补面积与参考范围
    primary = results[0]
    for comp in comps:
        cmask = lab == comp.cid
        comp.area = int(cmask.sum())
        comp.filled_px = int((cmask & ~primary.unfilled).sum())
        comp.unfilled_px = int((cmask & primary.unfilled).sum())
        comp.event_count = sum(1 for e in primary.events if e[0] == comp.cid)
        zone_vals = zone_model.zone[cmask]
        comp.zones = sorted(int(z) for z in np.unique(zone_vals))

    analysis = {
        "patch_size": P,
        "n_components": ncomp,
        "pool_px": int(pool.sum()),
        "mask_px": int(mask.sum()),
    }
    return RepairOutcome(
        results=results,
        rgb_input=rgb,
        mask=mask,
        components=comps,
        lines=lines,
        zone_model=zone_model,
        stats=stats,
        pool=pool,
        ref_boxes_used=ref_used,
        patch_size=P,
        analysis=analysis,
    )
