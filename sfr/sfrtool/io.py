"""线性灰度 PNG 读写与标注文件读写。

只接受真正的单通道灰度 PNG:
  * 8 位  (PIL 模式 L,   量程 0..255)
  * 16 位 (PIL 模式 I;16 系列, 量程 0..65535)
RGB / 调色板 / 带 alpha 的图像一律报错, 不做静默转换,
因为后续统计默认输入是线性光、单通道。
"""

from __future__ import annotations

import csv
import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image


@dataclass(frozen=True)
class GrayImage:
    """加载后的灰度图。

    values   float64, 保留原始线性数值 (8 位即 0..255, 16 位即 0..65535)
    norm     float64, 归一化到 0..1
    max_value 该位深的满量程
    bit_depth 8 或 16
    path      来源路径
    """

    values: np.ndarray
    norm: np.ndarray
    max_value: float
    bit_depth: int
    path: Path

    @property
    def shape(self) -> tuple[int, int]:
        return self.values.shape  # (行数, 列数)


def load_gray_png(path: str | Path) -> GrayImage:
    path = Path(path)
    with Image.open(path) as im:
        im.load()
        mode = im.mode
        if mode == "L":
            values = np.asarray(im, dtype=np.float64)
            max_value = 255.0
            bit_depth = 8
        elif mode in ("I;16", "I;16L", "I;16B", "I"):
            if mode == "I":
                values = np.asarray(im, dtype=np.float64)
                if values.min() < 0 or values.max() > 65535:
                    raise ValueError(f"{path}: 32 位整数图像超出 16 位灰度量程, 不支持")
            else:
                arr = np.asarray(im)
                if arr.dtype == np.uint16:
                    # Pillow >= 10: I;16 直接还原为主机字节序 uint16。
                    values = arr.astype(np.float64)
                else:
                    # 旧版 Pillow 的 I;16 经 numpy 会变成 32 位且可能字节序错乱,
                    # 按模式声明的字节序从原始字节还原。
                    if mode == "I;16B":
                        dtype = ">u2"
                    elif mode == "I;16L":
                        dtype = "<u2"
                    else:
                        dtype = "<u2" if np.little_endian else ">u2"
                    values = np.frombuffer(im.tobytes(), dtype=dtype).astype(np.float64)
                    values = values.reshape(im.size[1], im.size[0])
            max_value = 65535.0
            bit_depth = 16
        else:
            raise ValueError(
                f"{path}: 模式 {mode!r} 不是单通道灰度 PNG (仅支持 8 位 L 与 16 位 I;16);"
                "请先在线性空间转换为灰度 PNG"
            )
    norm = values / max_value
    return GrayImage(values=values, norm=norm, max_value=max_value,
                     bit_depth=bit_depth, path=path)


def save_gray_png(path: str | Path, norm: np.ndarray, bit_depth: int = 8) -> Path:
    """把 0..1 的线性浮点数组存成灰度 PNG (8 位或 16 位)。"""
    path = Path(path)
    a = np.clip(norm, 0.0, 1.0)
    if bit_depth == 8:
        out = np.rint(a * 255.0).astype(np.uint8)
        img = Image.fromarray(out, mode="L")
    elif bit_depth == 16:
        out = np.rint(a * 65535.0).astype("<u2")
        # 新版 Pillow 不接受显式 I;16 模式, 由 dtype 自动选择。
        img = Image.fromarray(out)
        if img.mode != "I;16":
            raise ValueError(f"16 位 PNG 写出失败: Pillow 选择了模式 {img.mode}")
    else:
        raise ValueError("bit_depth 只支持 8 或 16")
    img.save(path, format="PNG")
    return path


def to_display_uint8(norm: np.ndarray) -> np.ndarray:
    """生成叠加图用的 8 位显示图: 0.5%/99.5% 分位裁切后拉伸。"""
    lo, hi = np.quantile(norm, (0.005, 0.995))
    if hi <= lo:
        lo, hi = 0.0, 1.0
    scaled = np.clip((norm - lo) / (hi - lo), 0.0, 1.0)
    return np.rint(scaled * 255.0).astype(np.uint8)


# --------------------------------------------------------------------------
# 标注
# --------------------------------------------------------------------------

@dataclass(frozen=True)
class ROI:
    """人工标注的斜边选框, 坐标为原图像素坐标。

    x, y 为左上角; width/height 为像素数; id 为跨图像比对的稳定编号。
    """

    id: str
    x: int
    y: int
    width: int
    height: int
    note: str = ""

    def as_dict(self) -> dict:
        return {"id": self.id, "x": self.x, "y": self.y,
                "width": self.width, "height": self.height, "note": self.note}


def _coerce_roi(item: dict, index: int) -> ROI:
    try:
        x = int(round(float(item["x"])))
        y = int(round(float(item["y"])))
        w = int(round(float(item["width"])))
        h = int(round(float(item["height"])))
    except (KeyError, TypeError, ValueError) as exc:
        raise ValueError(f"第 {index + 1} 个选框缺少 x/y/width/height 或不是数值: {exc}")
    rid = str(item.get("id") or f"ROI{index + 1:02d}")
    note = str(item.get("note", ""))
    return ROI(id=rid, x=x, y=y, width=w, height=h, note=note)


def load_rois(path: str | Path) -> list[ROI]:
    """读取标注。支持两种格式, 按扩展名区分:

    JSON (推荐, 可携带备注):
      {"rois": [{"id": "A", "x": 10, "y": 20, "width": 60, "height": 40}, ...]}
      或直接给顶层数组。

    CSV (首行表头): id,x,y,width,height  (id 列可留空, 自动编号)
    """
    path = Path(path)
    suffix = path.suffix.lower()
    if suffix == ".json":
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            items = data.get("rois")
        else:
            items = data
        if not isinstance(items, list):
            raise ValueError(f"{path}: JSON 需为 ROI 数组或含 rois 数组的对象")
        rois = [_coerce_roi(it, i) for i, it in enumerate(items)]
    elif suffix == ".csv":
        rois = []
        with path.open("r", encoding="utf-8", newline="") as f:
            reader = csv.DictReader(f)
            required = {"x", "y", "width", "height"}
            if not reader.fieldnames or not required.issubset(reader.fieldnames):
                raise ValueError(f"{path}: CSV 表头需包含 x,y,width,height (可选 id,note)")
            for i, row in enumerate(reader):
                rois.append(_coerce_roi(row, i))
    else:
        raise ValueError(f"{path}: 标注文件仅支持 .json / .csv")
    if not rois:
        raise ValueError(f"{path}: 没有任何选框")
    ids = [r.id for r in rois]
    if len(set(ids)) != len(ids):
        raise ValueError(f"{path}: 选框 id 存在重复: {ids}")
    return rois


def save_rois_json(path: str | Path, rois: list[ROI]) -> Path:
    path = Path(path)
    path.write_text(
        json.dumps({"rois": [r.as_dict() for r in rois]}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return path
