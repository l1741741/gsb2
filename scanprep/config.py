"""配置加载与校验。

配置为 JSON，所有坐标均为原图像素坐标，矩形格式 [x, y, w, h]：

{
  "input": "scan.png",              # 相对配置文件所在目录解析
  "output_dir": "out",              # 输出目录；输出文件名固定加后缀，绝不覆盖 input
  "options": { ... },               # 见 DEFAULT_OPTIONS
  "blank_samples": [{"name": ..., "rect": [x, y, w, h]}],
  "protected": [
    {"name": "seal",   "type": "keep",       "rect": [...], "priority": 10},
    {"name": "pencil", "type": "faint_line", "rect": [...]}
  ]
}

保护区类型：
  keep       —— 图章、照片等，原图像素原样保留（羽化边缘混合回去）。
               别名 "stamp"、"photo" 均按 keep 处理。
  faint_line —— 淡铅笔线区域，照常做照明校正，但清稿时使用更温和的
               白化阈值，避免淡线被抹掉。

重叠规则（确定性的）：
  每个像素只属于 priority 最大的保护区；priority 缺省为 0；
  priority 相同则配置列表中靠后的区域优先。重叠部分会记入报告和
  未确信区域图（紫色），便于人工核对。
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path

DEFAULT_OPTIONS = {
    "tile_size": 64,               # 背景估计分块边长（像素）
    "background_percentile": 85,   # 每块取该百分位作为背景亮度
    "dark_factor": 0.6,            # 背景低于 参考白*dark_factor 视为过暗
    "reference_radius": 256,       # 空白采样区的参考有效半径（像素）
    "gain_max": 4.0,               # 校正增益上限，防止噪声被无限放大
    "gain_min": 0.5,               # 校正增益下限
    "feather": 6,                  # 保护区边缘羽化（像素）
    "clean_threshold": 0.08,       # 清稿白化膝点（0..1）
    "faint_clean_threshold": 0.03, # 淡线区的白化膝点
    "contact_sheet": True,         # 是否输出并排对比图
}

KEEP_ALIASES = {"keep", "stamp", "photo"}
VALID_TYPES = KEEP_ALIASES | {"faint_line"}


@dataclass
class Region:
    name: str
    type: str
    rect: tuple[int, int, int, int]  # x, y, w, h（已裁剪到图内）
    priority: int = 0
    order: int = 0  # 在配置列表中的序号，用于同优先级决胜

    @property
    def is_keep(self) -> bool:
        return self.type in KEEP_ALIASES


@dataclass
class Config:
    input_path: Path
    output_dir: Path
    blank_samples: list[tuple[str, tuple[int, int, int, int]]]
    protected: list[Region]
    options: dict = field(default_factory=dict)

    def option(self, key):
        return self.options.get(key, DEFAULT_OPTIONS[key])


def _parse_rect(raw, where: str) -> tuple[int, int, int, int]:
    if not (isinstance(raw, (list, tuple)) and len(raw) == 4):
        raise ValueError(f"{where}: rect 必须是 [x, y, w, h] 四元数组，得到 {raw!r}")
    x, y, w, h = (int(v) for v in raw)
    if w <= 0 or h <= 0:
        raise ValueError(f"{where}: rect 宽高必须为正，得到 {raw!r}")
    return x, y, w, h


def _clip_rect(rect, width: int, height: int, where: str):
    x, y, w, h = rect
    x0, y0 = max(0, x), max(0, y)
    x1, y1 = min(width, x + w), min(height, y + h)
    if x1 <= x0 or y1 <= y0:
        raise ValueError(f"{where}: 矩形 {rect} 完全在图像 {width}x{height} 之外")
    return (x0, y0, x1 - x0, y1 - y0)


def load_config(path: str | Path, image_size: tuple[int, int] | None = None) -> "Config":
    """加载配置。image_size 为 (宽, 高)；提供时把矩形裁剪到图内并校验。"""
    path = Path(path)
    data = json.loads(path.read_text(encoding="utf-8"))
    base = path.resolve().parent

    if "input" not in data:
        raise ValueError("配置缺少 input 字段")
    input_path = Path(data["input"])
    if not input_path.is_absolute():
        input_path = base / input_path
    output_dir = Path(data.get("output_dir", "scanprep_out"))
    if not output_dir.is_absolute():
        output_dir = base / output_dir

    options = dict(DEFAULT_OPTIONS)
    options.update(data.get("options", {}))

    blanks = []
    for i, b in enumerate(data.get("blank_samples", [])):
        rect = _parse_rect(b.get("rect"), f"blank_samples[{i}]")
        if image_size:
            rect = _clip_rect(rect, image_size[0], image_size[1], f"blank_samples[{i}]")
        blanks.append((b.get("name", f"blank_{i}"), rect))

    protected = []
    for i, p in enumerate(data.get("protected", [])):
        rtype = p.get("type", "keep")
        if rtype not in VALID_TYPES:
            raise ValueError(
                f"protected[{i}]: 未知类型 {rtype!r}，可选 {sorted(VALID_TYPES)}"
            )
        rect = _parse_rect(p.get("rect"), f"protected[{i}]")
        if image_size:
            rect = _clip_rect(rect, image_size[0], image_size[1], f"protected[{i}]")
        protected.append(
            Region(
                name=p.get("name", f"region_{i}"),
                type=rtype,
                rect=rect,
                priority=int(p.get("priority", 0)),
                order=i,
            )
        )

    return Config(
        input_path=input_path,
        output_dir=output_dir,
        blank_samples=blanks,
        protected=protected,
        options=options,
    )
