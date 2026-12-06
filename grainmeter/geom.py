"""几何与分割核心：连通区、精确欧氏距离变换、确定性种子分水线。

所有算法只使用标准库，且同样输入必然得到同样输出：
- 连通区使用 4 邻接，按扫描顺序编号 C0001...
- 距离变换为到最近背景像素的精确平方欧氏距离（Felzenszwalb 一维抛物线），
  计算时在掩码外补一圈零背景，使贴边截断区域也能感知图像边界。
- 分水线为确定性的标记控制分水岭：地形 h=-EDT²，堆键 (h, y, x, 种子序号)，
  按地形从低到高扩张；种子为强制标记，同地形并列按种子序号定夺，边界归属可重复。
"""

from __future__ import annotations

import heapq
import math
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

INF = 10 ** 18


@dataclass
class Component:
    cid: int                 # 1-based，扫描顺序
    pixels: List[int]        # 扁平下标 y*W+x
    bbox: Tuple[int, int, int, int]  # x0,y0,x1,y1（含）
    area: int

    @property
    def component_id(self) -> str:
        return f"C{self.cid:04d}"

    def touches_border(self, w: int, h: int) -> bool:
        x0, y0, x1, y1 = self.bbox
        return x0 == 0 or y0 == 0 or x1 == w - 1 or y1 == h - 1


def label_components(mask: Sequence[int], w: int, h: int) -> Tuple[List[int], List[Component]]:
    """4 邻接连通区标记。mask 为 W*H 的 0/1 序列。

    返回 (comp_of, components)；comp_of[i] 为 0（背景）或 1-based 连通区号。
    """
    n = w * h
    comp_of = [0] * n
    components: List[Component] = []
    for start in range(n):
        if not mask[start] or comp_of[start]:
            continue
        cid = len(components) + 1
        pixels: List[int] = []
        stack = [start]
        comp_of[start] = cid
        x0 = x1 = start % w
        y0 = y1 = start // w
        while stack:
            p = stack.pop()
            pixels.append(p)
            x = p % w
            y = p // w
            if x < x0:
                x0 = x
            elif x > x1:
                x1 = x
            if y < y0:
                y0 = y
            elif y > y1:
                y1 = y
            # 上
            if p >= w:
                q = p - w
                if mask[q] and not comp_of[q]:
                    comp_of[q] = cid
                    stack.append(q)
            # 下
            if p + w < n:
                q = p + w
                if mask[q] and not comp_of[q]:
                    comp_of[q] = cid
                    stack.append(q)
            # 左
            if x > 0:
                q = p - 1
                if mask[q] and not comp_of[q]:
                    comp_of[q] = cid
                    stack.append(q)
            # 右
            if x + 1 < w:
                q = p + 1
                if mask[q] and not comp_of[q]:
                    comp_of[q] = cid
                    stack.append(q)
        components.append(Component(cid=cid, pixels=pixels, bbox=(x0, y0, x1, y1), area=len(pixels)))
    return comp_of, components


def edt_squared_to_background(mask: Sequence[int], w: int, h: int) -> List[int]:
    """每个前景像素到最近背景（掩码 0；图像外补一圈背景）的平方欧氏距离。

    返回长度 W*H 的整数列表；背景像素为 0。
    """
    pw, ph = w + 2, h + 2
    # f=0 表示距离场站点（掩码背景 + 外补一圈虚拟背景），INF 表示待求前景
    f = [INF] * (pw * ph)
    for y in range(h):
        src_row = y * w
        dst_row = (y + 1) * pw + 1
        for x in range(w):
            if not mask[src_row + x]:
                f[dst_row + x] = 0
    for x in range(pw):
        f[x] = 0
        f[(ph - 1) * pw + x] = 0
    for y in range(ph):
        f[y * pw] = 0
        f[y * pw + pw - 1] = 0

    # 沿行做一维平方距离变换（源切片与目标数组分离）
    row_dt = [0] * (pw * ph)
    for y in range(ph):
        base = y * pw
        line = f[base:base + pw]
        _dt1d_sq(line, pw, row_dt, base)

    # 沿列做一维变换，取内框 W*H
    out = [0] * (w * h)
    col_src = [0] * ph
    col_dst = [0] * ph
    for x in range(pw):
        for y in range(ph):
            col_src[y] = row_dt[y * pw + x]
        _dt1d_sq(col_src, ph, col_dst, 0)
        if 1 <= x <= w:
            for y in range(h):
                out[y * w + (x - 1)] = col_dst[y + 1]
    return out


def _dt1d_sq(f: Sequence[int], n: int, dst: List[int], offset: int) -> None:
    """一维 min_i f[i] + (q-i)^2，Felzenszwalb 抛物线包络。结果写入 dst[offset:offset+n]。"""
    v = [0] * n
    z = [0.0] * (n + 1)
    k = 0
    v[0] = 0
    z[0] = -math.inf
    z[1] = math.inf
    for q in range(1, n):
        fq = f[q]
        vk = v[k]
        s = ((fq + q * q) - (f[vk] + vk * vk)) / (2.0 * q - 2.0 * vk)
        while s <= z[k]:
            k -= 1
            vk = v[k]
            s = ((fq + q * q) - (f[vk] + vk * vk)) / (2.0 * q - 2.0 * vk)
        k += 1
        v[k] = q
        z[k] = s
        z[k + 1] = math.inf
    k = 0
    for q in range(n):
        while z[k + 1] < q:
            k += 1
        vk = v[k]
        dst[offset + q] = (q - vk) * (q - vk) + f[vk]


@dataclass
class AutoSeed:
    x: int
    y: int
    d2: int
    component_cid: int
    cluster_size: int


def find_auto_seeds(mask: Sequence[int], w: int, h: int,
                    comp_of: Sequence[int], components: Sequence[Component],
                    dist2: Optional[Sequence[int]] = None,
                    peak_frac: float = 0.45, min_peak_d: float = 3.0) -> List[AutoSeed]:
    """从距离变换的高值簇提取自动种子。

    规则（确定性）：
    - 每连通区取 dmax；候选像素要求 d >= max(min_peak_d, peak_frac*dmax)；
    - 候选像素按 4 邻接聚成峰簇，每簇取 d 最大者（并列取 y 再 x 最小）为一个种子；
    - 阈值过高导致无候选时该连通区不产种子（后续留待确认）。
    """
    if dist2 is None:
        dist2 = edt_squared_to_background(mask, w, h)
    seeds: List[AutoSeed] = []
    for comp in components:
        cid = comp.cid
        dmax2 = 0
        for p in comp.pixels:
            if dist2[p] > dmax2:
                dmax2 = dist2[p]
        dmax = math.sqrt(dmax2)
        thr = max(min_peak_d, peak_frac * dmax)
        thr2 = int(math.ceil(thr * thr))
        cand = bytearray(w * h)
        for p in comp.pixels:
            if dist2[p] >= thr2:
                cand[p] = 1
        # 峰簇标记
        seen = bytearray(w * h)
        for start in comp.pixels:
            if not cand[start] or seen[start]:
                continue
            stack = [start]
            seen[start] = 1
            cluster: List[int] = []
            while stack:
                p = stack.pop()
                cluster.append(p)
                x = p % w
                y = p // w
                if p >= w:
                    q = p - w
                    if cand[q] and not seen[q]:
                        seen[q] = 1; stack.append(q)
                if p + w < w * h:
                    q = p + w
                    if cand[q] and not seen[q]:
                        seen[q] = 1; stack.append(q)
                if x > 0:
                    q = p - 1
                    if cand[q] and not seen[q]:
                        seen[q] = 1; stack.append(q)
                if x + 1 < w:
                    q = p + 1
                    if cand[q] and not seen[q]:
                        seen[q] = 1; stack.append(q)
            # 簇内 argmax：d2 降序，并列 y 升序、x 升序
            best = cluster[0]
            for p in cluster[1:]:
                bp = best
                key_p = (dist2[p], -(p // w), -(p % w))
                key_b = (dist2[bp], -(bp // w), -(bp % w))
                if key_p > key_b:
                    best = p
            seeds.append(AutoSeed(
                x=best % w, y=best // w, d2=dist2[best],
                component_cid=cid, cluster_size=len(cluster)))
    # 全局按 (组件扫描序, y, x) 排序，保证种子编号确定
    seeds.sort(key=lambda s: (s.component_cid, s.y, s.x))
    return seeds


def watershed_component(mask: Sequence[int], w: int, h: int, comp: Component,
                         seeds: Sequence[Tuple[int, int, int]],
                         dist2: Sequence[int]) -> List[Tuple[int, int]]:
    """对单个连通区做确定性标记控制分水岭。

    seeds: [(px_x, px_y, basin_key), ...]，basin_key 为非负整数（并列时小者优先）。
    返回 [(flat_index, basin_key), ...]，覆盖 comp.pixels 全部像素。

    地形取 h = -d2（距离峰=地形低点），堆键为 (h, y, x, 标签)，按地形从低到高扩张。
    每个像素只入堆一次：种子是强制标记并预先定主；普通像素由最先扩张到它的邻居
    所属波继承标签（先达归属），因此分界沿距离变换鞍部延伸成对角阶梯，且同样输入
    必然得到同样的边界像素归属。
    """
    n = w * h
    owner_key = [-1] * n
    assigned = bytearray(n)   # 归属已定（种子预先定；普通像素出堆时定）
    queued = bytearray(n)     # 已进入堆（每个像素至多一个堆项）
    expanded = bytearray(n)   # 该像素的邻居扩张是否已执行
    heap: List[Tuple[int, int, int, int]] = []
    # 同像素多个种子时取 basin_key 最小者（正常流程中重复种子已在校验阶段剔除）
    seed_pixel_key: Dict[int, int] = {}
    for sx, sy, key in seeds:
        p = sy * w + sx
        old = seed_pixel_key.get(p)
        if old is None or key < old:
            seed_pixel_key[p] = key
    for p, key in seed_pixel_key.items():
        owner_key[p] = key
        assigned[p] = 1
        queued[p] = 1
        heapq.heappush(heap, (-dist2[p], p // w, p % w, key))

    comp_pixels_set = set(comp.pixels)
    while heap:
        _hlev, y, x, key = heapq.heappop(heap)
        p = y * w + x
        if expanded[p]:
            continue
        expanded[p] = 1
        if not assigned[p]:
            assigned[p] = 1
            owner_key[p] = key
        # 4 邻扩张；尚未入堆/未定主的邻居由当前波首次认领
        for q in _neighbors(p, w, h):
            if q not in comp_pixels_set or assigned[q] or queued[q]:
                continue
            queued[q] = 1
            heapq.heappush(heap, (-dist2[q], q // w, q % w, key))

    result: List[Tuple[int, int]] = []
    missing = 0
    for p in comp.pixels:
        k = owner_key[p]
        if k < 0:
            missing += 1
        else:
            result.append((p, k))
    if missing:
        # 理论上 4 邻连通 + 至少一个种子不会发生；兜底报错而非丢面积
        raise RuntimeError(f"分水线未能覆盖组件 {comp.component_id} 的 {missing} 个像素")
    return result


def _neighbors(p: int, w: int, h: int) -> Tuple[int, ...]:
    y, x = divmod(p, w)
    res = []
    if y > 0:
        res.append(p - w)
    if y + 1 < h:
        res.append(p + w)
    if x > 0:
        res.append(p - 1)
    if x + 1 < w:
        res.append(p + 1)
    return tuple(res)


def boundary_pixels(label_map: Sequence[int], w: int, h: int) -> Tuple[bytearray, bytearray]:
    """返回 (internal_boundary, outer_contour) 两个 W*H 的 0/1 数组。

    internal_boundary: 与不同标签（均非 0）4 相邻的标签像素。
    outer_contour:     标签像素与 0（背景/孔/图外）4 相邻。
    """
    internal = bytearray(w * h)
    outer = bytearray(w * h)
    for y in range(h):
        for x in range(w):
            p = y * w + x
            lab = label_map[p]
            if lab == 0:
                continue
            is_outer = False
            is_internal = False
            for q in _neighbors(p, w, h):
                nl = label_map[q]
                if nl == 0:
                    is_outer = True
                elif nl != lab:
                    is_internal = True
            if is_outer:
                outer[p] = 1
            if is_internal:
                internal[p] = 1
    return internal, outer


def adjacency(label_map: Sequence[int], w: int, h: int) -> Dict[int, set]:
    """每个标签的 4 邻不同标签集合（不含 0）。"""
    adj: Dict[int, set] = {}
    for p, lab in enumerate(label_map):
        if lab == 0:
            continue
        s = adj.setdefault(lab, set())
        for q in _neighbors(p, w, h):
            nl = label_map[q]
            if nl != 0 and nl != lab:
                s.add(nl)
    return adj
