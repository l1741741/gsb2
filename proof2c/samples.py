"""内置测试样例生成。

画布 260x200, 两张色版包含:
- 相邻色边主接缝(A、B 直接相接, 零纸缝, 对应版面接边场景)
- 应保留的 3px 细白缝(B 版内部纸缝, 蒙版保护)
- 被保护的内孔(从 A 版物理挖空 + 蒙版保护)
- 单像素相接的尖角细颈(蒙版保护, 验证细缝规则一致)
- 两版故意重叠的舌形区域(验证重叠区覆盖关系不变)
- 蒙版另保护一条主接缝段, 验证该段不允许新增着墨
"""

from __future__ import annotations

from pathlib import Path

import numpy as np

from .plate_io import save_binary_png

W, H = 260, 200


def _rect(grid: np.ndarray, x0: int, y0: int, x1: int, y1: int) -> None:
    grid[y0:y1, x0:x1] = True


def generate_sample(outdir: str | Path) -> dict[str, Path]:
    outdir = Path(outdir)
    outdir.mkdir(parents=True, exist_ok=True)

    plate_a = np.zeros((H, W), dtype=bool)
    plate_b = np.zeros((H, W), dtype=bool)
    mask = np.zeros((H, W), dtype=bool)  # True = 受保护

    # ---- 主体两块隔 2px 纸缝相接: A [20,118), B [120,240), 纸缝 x118,119 ----
    _rect(plate_a, 20, 40, 118, 160)
    _rect(plate_b, 120, 40, 240, 160)

    # ---- A 块内孔 12x12: 物理挖空成纸面, 并加蒙版禁止补边回填 ----
    plate_a[80:92, 60:72] = False
    _rect(mask, 60, 80, 72, 92)

    # ---- 3px 细白缝: B 内部纵向纸缝 x=180..182, 两侧都是 B 的墨 ----
    plate_b[60:140, 180:183] = False
    _rect(mask, 180, 60, 183, 140)

    # ---- 单像素相接尖角: B 小方块仅以 1px 细颈连到主体(主体下沿 y=160) ----
    _rect(plate_b, 200, 150, 216, 166)
    plate_b[149:150, 207:208] = True       # 1px 细颈
    _rect(mask, 198, 146, 218, 151)        # 细颈及邻接纸面受保护

    # ---- 蒙版保护的接缝段: 主接缝下半段 y=130..160 的纸缝禁止补边 ----
    _rect(mask, 118, 130, 120, 160)

    # ---- 两版重叠舌形区: A 舌伸进 B 的范围, 验证重叠覆盖关系保持 ----
    _rect(plate_a, 108, 34, 128, 48)      # 与 A 主体(y>=40)相接
    _rect(plate_b, 116, 34, 150, 48)      # x=116..127 与 A 重叠

    paths = {
        "色版A": outdir / "plate_a.png",
        "色版B": outdir / "plate_b.png",
        "保护蒙版": outdir / "mask.png",
    }
    save_binary_png(paths["色版A"], plate_a)
    save_binary_png(paths["色版B"], plate_b)
    save_binary_png(paths["保护蒙版"], mask)
    return paths
