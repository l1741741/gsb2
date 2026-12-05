"""Bayer 相位与同色位几何。

四种 CFA 排列均以 2x2 周期的左上两字母命名（约定与 dcraw/RawPy 一致）：

    RGGB        GRBG        GBRG        BGGR
    +----+      +----+      +----+      +----+
    | R  G|     | G  R|     | G  B|     | B  G|
    | G  B|     | B  G|     | R  G|     | G  R|
    +----+      +----+      +----+      +----+

同色位（同一种 CFA 颜色的传感器位置）的物理间距恒为 2：
水平/竖直偏移 2，两条对角线上偏移 (2,2)。
"""

from __future__ import annotations

# pattern 名 -> 2x2 单元内的字符矩阵
PHASE_CHARS: dict[str, tuple[tuple[str, str], tuple[str, str]]] = {
    "RGGB": (("R", "G"), ("G", "B")),
    "GRBG": (("G", "R"), ("B", "G")),
    "GBRG": (("G", "B"), ("R", "G")),
    "BGGR": (("B", "G"), ("G", "R")),
}

PATTERNS = tuple(PHASE_CHARS.keys())


def color_at(pattern: str, row: int, col: int) -> str:
    """传感器绝对坐标 (row, col) 处的 CFA 颜色字符。

    坐标可为负数（裁片外），取模规则与传感器周期一致。
    """
    if pattern not in PHASE_CHARS:
        raise ValueError(f"未知 Bayer 排列 {pattern!r}，支持: {', '.join(PATTERNS)}")
    block = PHASE_CHARS[pattern]
    return block[row % 2][col % 2]


def same_color_offsets(max_ring: int, kind: str) -> list[tuple[int, int]]:
    """枚举同色位相对偏移，按同色晶格上的“环”升序。

    环号 = max(|dr|/2, |dc|/2)（同色位两方向偏移都是偶数）。
    R/B 平面只有轴对齐偏移；G 平面还含两条对角线。
    同一环内顺序固定（上、下、左、右、对角），保证结果可复现、与输入顺序无关。
    """
    if max_ring < 1:
        raise ValueError("max_ring 必须 >= 1")
    offsets: list[tuple[int, int]] = []
    for ring in range(1, max_ring + 1):
        d = 2 * ring
        ring_members = [(-d, 0), (d, 0), (0, -d), (0, d)]
        if kind == "G":
            ring_members += [(-d, -d), (-d, d), (d, -d), (d, d)]
        elif kind != "RB":
            raise ValueError(f"kind 必须是 'G' 或 'RB'，得到 {kind!r}")
        offsets.extend(ring_members)
    return offsets


def axis_of(dr: int, dc: int) -> str:
    """同色位偏移所属的方向轴名称。"""
    if dr == 0 and dc != 0:
        return "horizontal"
    if dc == 0 and dr != 0:
        return "vertical"
    if dr == dc:
        return "diag_down"
    if dr == -dc:
        return "diag_up"
    return "other"
