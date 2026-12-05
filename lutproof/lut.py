"""常见文本三维 LUT 的读取与写出。

目前完整支持 Adobe / DaVinci / Nuke 通用的 ``.cube`` 文本格式：

* ``LUT_3D_SIZE N``：N×N×N 颜色格；
* ``DOMAIN_MIN r g b`` / ``DOMAIN_MAX r g b``：表定义的输入范围（缺省 0..1）；
  也接受 ``LUT_3D_INPUT_RANGE min max``；
* ``TITLE "..."`` 与 ``#`` 注释；
* 数据行每行三个浮点数（输出 R G B）。

排列约定（与 Adobe Cube 规范及主流软件一致）：**红色索引变化最快，其次绿色，
蓝色最慢**。即第 k 个数据行对应格坐标 ``(ir, ig, ib)``，其中
``k = (ib * N + ig) * N + ir``。本模块的扁平数组也按同一索引存放，因此
``sample`` 里的角点 gathers 与文件顺序严格对应。
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from pathlib import Path
from typing import List, Optional, Sequence, Tuple

class LUTError(ValueError):
    """LUT 文件无法解析或参数非法。"""


@dataclass
class LUT3D:
    """一张 N³ 三维 LUT。

    ``r/g/b`` 是长度 ``N**3`` 的输出通道数组，扁平索引
    ``idx(ir, ig, ib) = (ib*N + ig)*N + ir``（R 最快）。
    """

    size: int
    r: List[float]
    g: List[float]
    b: List[float]
    domain_min: Tuple[float, float, float] = (0.0, 0.0, 0.0)
    domain_max: Tuple[float, float, float] = (1.0, 1.0, 1.0)
    title: str = ""
    source: Optional[str] = None
    fmt: str = "cube"
    notes: List[str] = field(default_factory=list)

    def __post_init__(self) -> None:
        n3 = self.size ** 3
        if self.size < 2:
            raise LUTError(f"三维 LUT 边长至少为 2，收到 {self.size}")
        if not (len(self.r) == len(self.g) == len(self.b) == n3):
            raise LUTError(
                f"LUT 数据长度错误: N={self.size} 需要 {n3} 行，"
                f"实际 {len(self.r)}/{len(self.g)}/{len(self.b)}"
            )
        for name, dom in (("domain_min", self.domain_min), ("domain_max", self.domain_max)):
            if len(dom) != 3 or not all(math.isfinite(v) for v in dom):
                raise LUTError(f"{name} 必须是 3 个有限数")
        for c, lo, hi in zip(range(3), self.domain_min, self.domain_max):
            if hi <= lo:
                raise LUTError(f"输入范围第 {c} 维上限 {hi} 不大于下限 {lo}")

    def index(self, ir: int, ig: int, ib: int) -> int:
        n = self.size
        return (ib * n + ig) * n + ir

    def node_output(self, ir: int, ig: int, ib: int) -> Tuple[float, float, float]:
        i = self.index(ir, ig, ib)
        return self.r[i], self.g[i], self.b[i]

    def node_coord_norm(self, ir: int, ig: int, ib: int) -> Tuple[float, float, float]:
        """格点对应的归一化输入坐标（把格索引映射回 DOMAIN 范围）。"""
        n = self.size
        dm, dM = self.domain_min, self.domain_max
        return (
            dm[0] + (dM[0] - dm[0]) * ir / (n - 1),
            dm[1] + (dM[1] - dm[1]) * ig / (n - 1),
            dm[2] + (dM[2] - dm[2]) * ib / (n - 1),
        )

    def output_range(self) -> Tuple[float, float, float, float, float, float]:
        return (min(self.r), max(self.r), min(self.g), max(self.g), min(self.b), max(self.b))

    def summary(self) -> str:
        rmin, rmax, gmin, gmax, bmin, bmax = self.output_range()
        src = self.source or "<内存>"
        return (
            f"[{self.fmt}] {self.title or '(无标题)'}  来源: {src}\n"
            f"  格尺寸: {self.size} x {self.size} x {self.size}（{self.size**3} 个颜色格，R 最快）\n"
            f"  输入范围 DOMAIN_MIN={tuple(round(v, 6) for v in self.domain_min)} "
            f"DOMAIN_MAX={tuple(round(v, 6) for v in self.domain_max)}\n"
            f"  输出范围 R[{rmin:.6g},{rmax:.6g}] G[{gmin:.6g},{gmax:.6g}] B[{bmin:.6g},{bmax:.6g}]"
        )


# ---------------------------------------------------------------------------
# .cube 解析
# ---------------------------------------------------------------------------

def _to_float(token: str, lineno: int) -> float:
    try:
        return float(token)
    except ValueError as exc:
        raise LUTError(f"第 {lineno} 行无法解析为浮点数: {token!r}") from exc


def parse_cube_text(text: str, source: Optional[str] = None) -> LUT3D:
    size: Optional[int] = None
    domain_min = (0.0, 0.0, 0.0)
    domain_max = (1.0, 1.0, 1.0)
    title = ""
    rows: List[Tuple[float, float, float]] = []
    notes: List[str] = []

    for lineno, raw_line in enumerate(text.splitlines(), start=1):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        # 去掉行内注释（cube 官方不支持，但宽松处理）
        if "#" in line:
            line = line[: line.index("#")].strip()
            if not line:
                continue
        tokens = line.split()
        key = tokens[0].upper()

        if key == "LUT_3D_SIZE":
            if len(tokens) < 2:
                raise LUTError(f"第 {lineno} 行 LUT_3D_SIZE 缺少边长")
            size = int(_to_float(tokens[1], lineno))
            continue
        if key in ("DOMAIN_MIN", "DOMAIN_MAX"):
            if len(tokens) < 4:
                raise LUTError(f"第 {lineno} 行 {key} 需要 3 个数值")
            vals = tuple(_to_float(tokens[i], lineno) for i in (1, 2, 3))
            if key == "DOMAIN_MIN":
                domain_min = vals  # type: ignore[assignment]
            else:
                domain_max = vals  # type: ignore[assignment]
            continue
        if key == "LUT_3D_INPUT_RANGE":
            if len(tokens) < 3:
                raise LUTError(f"第 {lineno} 行 LUT_3D_INPUT_RANGE 需要 min max")
            lo = _to_float(tokens[1], lineno)
            hi = _to_float(tokens[2], lineno)
            domain_min = (lo, lo, lo)
            domain_max = (hi, hi, hi)
            continue
        if key == "TITLE":
            title = line[len(tokens[0]) :].strip().strip('"').strip("'")
            continue
        if key in ("LUT_1D_SIZE", "LUT_1D_INPUT_RANGE"):
            raise LUTError(
                f"第 {lineno} 行是一维 LUT 指令（{key}），本工具只处理三维颜色格；"
                "请提供 LUT_3D_SIZE 的 .cube"
            )
        if key in ("LUT_1D", "LUT_2D", "LUT_3D"):
            notes.append(f"第 {lineno} 行出现未使用的指令 {key}")
            continue

        # 其余行视为颜色格数据：至少 3 个浮点数
        nums: List[float] = []
        for tok in tokens:
            try:
                nums.append(float(tok))
            except ValueError:
                break
        if len(nums) >= 3:
            rows.append((nums[0], nums[1], nums[2]))
        else:
            raise LUTError(f"第 {lineno} 行无法识别的 cube 指令或数据: {raw_line!r}")

    if not rows:
        raise LUTError("cube 文件中没有任何颜色格数据行")

    if size is None:
        n = int(round(round(len(rows) ** (1 / 3), 6)))
        if n ** 3 != len(rows):
            raise LUTError(
                f"没有 LUT_3D_SIZE 且数据行数 {len(rows)} 不是完全立方数，无法推断格尺寸"
            )
        size = n
        notes.append(f"未声明 LUT_3D_SIZE，按 {size}³ 推断")
    if len(rows) != size ** 3:
        raise LUTError(
            f"颜色格行数 {len(rows)} 与 LUT_3D_SIZE={size} 要求的 {size**3} 不一致"
        )

    r = [row[0] for row in rows]
    g = [row[1] for row in rows]
    b = [row[2] for row in rows]
    return LUT3D(
        size=size,
        r=r,
        g=g,
        b=b,
        domain_min=domain_min,
        domain_max=domain_max,
        title=title,
        source=source,
        fmt="cube",
        notes=notes,
    )


def load_lut(path: str | Path) -> LUT3D:
    """按扩展名选择解析器；目前支持 ``.cube``（及内容为 cube 文本的 ``.txt``）。"""
    path = Path(path)
    try:
        raw = path.read_bytes()
    except OSError as exc:
        raise LUTError(f"无法读取 LUT {path}: {exc}") from exc
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        text = raw.decode("latin-1")
    suffix = path.suffix.lower()
    if suffix in (".cube", ".txt", ".lut"):
        lut = parse_cube_text(text, source=str(path))
    else:
        # 即使扩展名陌生，也尝试按 cube 文本解析（很多团队把 cube 改名成 .lut）
        try:
            lut = parse_cube_text(text, source=str(path))
        except LUTError as exc:
            raise LUTError(
                f"不支持的 LUT 格式 {suffix or '(无扩展名)'}：当前版本支持文本 .cube "
                f"三维 LUT（含 DOMAIN_MIN/MAX）。原始错误: {exc}"
            ) from exc
    return lut


# ---------------------------------------------------------------------------
# .cube 写出（R 最快的标准顺序）
# ---------------------------------------------------------------------------

def format_cube_value(v: float) -> str:
    # .17g 保证浮点往返；避免 0.9 被写成 0.90000000000000002 以外的歧义
    return format(v, ".17g")


def lut_to_cube_text(lut: LUT3D, *, write_domain: bool = True) -> str:
    n = lut.size
    lines: List[str] = ["# Generated by lutproof — 3D LUT (R fastest, G middle, B slowest)"]
    if lut.title:
        lines.append(f'TITLE "{lut.title}"')
    lines.append(f"LUT_3D_SIZE {n}")
    if write_domain:
        dm = lut.domain_min
        dM = lut.domain_max
        lines.append(
            "DOMAIN_MIN " + " ".join(format_cube_value(v) for v in dm)
        )
        lines.append(
            "DOMAIN_MAX " + " ".join(format_cube_value(v) for v in dM)
        )
    for ib in range(n):
        for ig in range(n):
            for ir in range(n):
                i = lut.index(ir, ig, ib)
                lines.append(
                    f"{format_cube_value(lut.r[i])} "
                    f"{format_cube_value(lut.g[i])} "
                    f"{format_cube_value(lut.b[i])}"
                )
    return "\n".join(lines) + "\n"


def write_cube(lut: LUT3D, path: str | Path) -> Path:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(lut_to_cube_text(lut), encoding="utf-8")
    return path


def affine_lut(
    size: int,
    fr: Sequence[float],
    fg: Sequence[float],
    fb: Sequence[float],
    *,
    title: str = "",
) -> LUT3D:
    """用三个通道的仿射映射 ``out = a*x + c``（``fr=(a,c)`` 等）在格点上建表。

    因为仿射函数的三线性插值是精确的，这类表可用于端到端数值核对。
    映射结果不做夹取（允许表输出超出 0..1，与真实 LUT 一致）。
    """
    if size < 2:
        raise LUTError("size 必须 >= 2")
    r = [0.0] * (size ** 3)
    g = [0.0] * (size ** 3)
    b = [0.0] * (size ** 3)
    ar, cr = fr
    ag, cg = fg
    ab, cb = fb
    for ib in range(size):
        zb = ib / (size - 1)
        for ig in range(size):
            yg = ig / (size - 1)
            for ir in range(size):
                xr = ir / (size - 1)
                i = (ib * size + ig) * size + ir
                r[i] = ar * xr + cr
                g[i] = ag * yg + cg
                b[i] = ab * zb + cb
    return LUT3D(size=size, r=r, g=g, b=b, title=title)


def channel_swap_lut(size: int = 2, *, title: str = "RB swap") -> LUT3D:
    """R<->B 通道交换表：``(R,G,B) -> (B,G,R)``。仿射置换，插值精确。"""
    r = [0.0] * (size ** 3)
    g = [0.0] * (size ** 3)
    b = [0.0] * (size ** 3)
    for ib in range(size):
        zb = ib / (size - 1)
        for ig in range(size):
            yg = ig / (size - 1)
            for ir in range(size):
                xr = ir / (size - 1)
                i = (ib * size + ig) * size + ir
                r[i] = zb   # 输出 R = 输入 B 坐标
                g[i] = yg
                b[i] = xr   # 输出 B = 输入 R 坐标
    return LUT3D(size=size, r=r, g=g, b=b, title=title)


def identity_lut(size: int = 33, *, title: str = "identity") -> LUT3D:
    """恒等表：格点输出等于格坐标。N-1 取 2 的幂时格坐标都是二进制精确值。"""
    r = [0.0] * (size ** 3)
    g = [0.0] * (size ** 3)
    b = [0.0] * (size ** 3)
    for ib in range(size):
        for ig in range(size):
            for ir in range(size):
                i = (ib * size + ig) * size + ir
                r[i] = ir / (size - 1)
                g[i] = ig / (size - 1)
                b[i] = ib / (size - 1)
    return LUT3D(size=size, r=r, g=g, b=b, title=title)
