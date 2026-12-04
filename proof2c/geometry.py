"""二值色版的几何运算: 距离变换、补边、平移、露白检测。

约定: 所有色版用 bool 的 numpy 数组表示, True(=1)表示着墨(原图黑色),
False 表示纸面。数组形状为 (高, 宽)。
"""

from __future__ import annotations

import numpy as np


def _edt_1d(values: np.ndarray) -> np.ndarray:
    """一维 Felzenszwalb-Huttenlocher 平方距离变换。

    输入每点的初始平方距离(着墨点为 0, 非着墨点为无穷大),
    返回每点到最近着墨点的平方距离, 只在数组的这一条轴上计算。
    """
    n = values.shape[0]
    # 抛物线下包络所用的交点队列: v[k] 抛物线索引, z[k] 交点位置
    v = np.empty(n, dtype=np.int64)
    z = np.empty(n + 1, dtype=np.float64)
    f = values.astype(np.float64, copy=False)

    k = 0
    v[0] = 0
    z[0] = -np.inf
    z[1] = np.inf
    for q in range(1, n):
        # 抛物线 q 与当前包络末段 v[k] 的交点
        s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2.0 * (q - v[k]))
        while s <= z[k]:
            k -= 1
            s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2.0 * (q - v[k]))
        k += 1
        v[k] = q
        z[k] = s
        z[k + 1] = np.inf

    out = np.empty(n, dtype=np.float64)
    k = 0
    for q in range(n):
        while z[k + 1] < q:
            k += 1
        d = v[k] - q
        out[q] = f[v[k]] + d * d
    return out


def euclidean_distance_to_ink(plate: np.ndarray) -> np.ndarray:
    """每个纸面像素到最近着墨像素的欧氏距离(像素), 着墨点距离为 0。

    二维距离可分离: 先对每行做一维变换, 再对每列做一维变换,
    最后开平方。纯 numpy 实现, 不依赖 scipy。
    """
    ink = plate.astype(bool)
    if not ink.any():
        # 没有任何着墨点时距离无定义, 返回无穷大, 调用方据此不会补边
        return np.full(ink.shape, np.inf, dtype=np.float64)

    # FH 算法用有限哨兵值代替无穷大: 每条轴上真实平方距离 <= (n-1)^2,
    # 取 max(H,W)^2 保证真实着墨点的抛物线在两遍变换中始终胜出,
    # 也避免 inf-inf 产生 NaN。
    big = float(max(ink.shape) ** 2)
    init = np.where(ink, 0.0, big).astype(np.float64)
    # 行方向: 对每一行独立做一维变换
    row_pass = np.apply_along_axis(_edt_1d, axis=1, arr=init)
    # 列方向: 转置后同样沿“行”处理, 再转回来
    col_pass = np.apply_along_axis(_edt_1d, axis=1, arr=row_pass.T).T
    return np.sqrt(col_pass)


def add_trap(
    target: np.ndarray,
    neighbor: np.ndarray,
    width_px: int,
    protected: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """对 ``target`` 色版做补边(向另一色版方向扩边)。

    补边候选像素同时满足:
    1. 是纸面像素, 且 ``target`` 尚未着墨(两版已重叠区域原样保留,
       原有覆盖关系不动);
    2. 位于两版之间的接边带内: 到 ``target`` 着墨区的欧氏距离
       <= ``width_px``, 同时到 ``neighbor`` 着墨区的距离也
       <= ``width_px``, 即只在两版相邻处扩边, 远离另一色版的
       孤立纸面(纯纸色留白、色版内部内孔)不会被补掉;
    3. 不落在 ``neighbor`` 已有着墨的位置——补边写在两版之间的
       纸面上, 错位拉开时它留在被补色版上填补露白, 错位叠合时
       它被另一色版盖住, 不改变叠印次序下的显示;
    4. 不在保护蒙版 ``protected`` 内(蒙版 True 的像素禁止新增着墨)。

    宽纸缝(如 3px 细白缝配 2px 补边)两侧扩边后仍保留纸面; 细缝、
    尖角、单像素相接处使用完全相同的距离与保护规则。

    返回 (补边后的色版, 新增着墨位置图), 两者都是 bool 数组。
    """
    if target.shape != neighbor.shape:
        raise ValueError("两张色版尺寸不一致, 无法补边")
    if width_px < 0:
        raise ValueError("补边宽度必须是非负整数像素")

    target_b = target.astype(bool)
    neighbor_b = neighbor.astype(bool)

    if width_px == 0:
        return target_b.copy(), np.zeros_like(target_b)

    dist_target = euclidean_distance_to_ink(target_b)
    dist_neighbor = euclidean_distance_to_ink(neighbor_b)
    w = float(width_px)
    paper = ~target_b & ~neighbor_b
    # 接边带: 两版之间、离两版都不超过补边宽度的纸面像素
    candidates = paper & (dist_target <= w) & (dist_neighbor <= w)
    if protected is not None:
        if protected.shape != target_b.shape:
            raise ValueError("保护蒙版尺寸与色版不一致")
        candidates &= ~protected.astype(bool)

    new_ink = candidates
    trapped = target_b | new_ink
    return trapped, new_ink


def shift_plate(plate: np.ndarray, dx: int, dy: int) -> np.ndarray:
    """整数像素平移色版以模拟套印误差, 移出画布的部分截断丢弃。

    dx>0 向右、dx<0 向左; dy>0 向下、dy<0 向上。空白处补纸面(False),
    不做环绕填充。
    """
    h, w = plate.shape
    out = np.zeros_like(plate, dtype=bool)
    if dx == 0 and dy == 0:
        return plate.astype(bool).copy()

    # 源区域(原画布上参与移动的范围)与目标区域(移动后落在画布内的范围)
    src_x0 = max(0, -dx)
    src_x1 = min(w, w - dx)
    src_y0 = max(0, -dy)
    src_y1 = min(h, h - dy)
    dst_x0 = max(0, dx)
    dst_x1 = dst_x0 + (src_x1 - src_x0)
    dst_y0 = max(0, dy)
    dst_y1 = dst_y0 + (src_y1 - src_y0)

    if src_x1 > src_x0 and src_y1 > src_y0:
        out[dst_y0:dst_y1, dst_x0:dst_x1] = plate[src_y0:src_y1, src_x0:src_x1]
    return out


def paper_gaps(reference_ink: np.ndarray, shifted_ink: np.ndarray) -> np.ndarray:
    """露白检测: 基准套准下应有墨、平移后却露出纸色的像素。

    ``reference_ink`` 为套准时的两版并集, ``shifted_ink`` 为施加偏移后的
    两版并集。返回 bool 数组, True 即露白位置。预览中两套对比使用同一
    基准, 因此露白标记的偏移口径完全一致。
    """
    return reference_ink.astype(bool) & ~shifted_ink.astype(bool)
