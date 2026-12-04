"""场景配置：声源参数、头部朝向表与 JSON 载入。"""

import json
import os
from dataclasses import dataclass, field

from .headings import HeadingTable


@dataclass
class SourceSpec:
    """一路单声道声源的空间与播放参数。"""

    name: str
    wav_path: str
    azimuth_deg: float          # 世界系方位角，正前 0°，向右为正，可超一圈
    distance_m: float           # 距离（米），只作用于本路增益
    gain_db: float = 0.0        # 该路响度（分贝）
    offset_seconds: float = 0.0  # 开始播放偏移，可为负（提前播放，越界截去）

    def validate(self):
        if self.distance_m <= 0:
            raise ValueError(f"声源 {self.name!r} 的距离必须为正数")
        return self


@dataclass
class HeadingPoint:
    time_seconds: float
    azimuth_deg: float


@dataclass
class SceneConfig:
    sample_rate: int
    output_seconds: float
    sources: list
    heading_points: list
    base_dir: str = "."
    master_gain_db: float = 0.0
    normalize: bool = False
    max_itd_seconds: float = 0.00065

    def validate(self):
        if self.sample_rate <= 0:
            raise ValueError("采样率必须为正数")
        if self.output_seconds <= 0:
            raise ValueError("输出时长必须为正数")
        if not self.sources:
            raise ValueError("至少需要一路声源")
        if not self.heading_points:
            raise ValueError("至少需要一条头部朝向记录")
        if self.max_itd_seconds < 0:
            raise ValueError("最大双耳时间差不能为负")
        names = [s.name for s in self.sources]
        if len(names) != len(set(names)):
            raise ValueError("声源名称必须唯一")
        for source in self.sources:
            source.validate()
        return self

    def heading_table(self):
        return HeadingTable(
            [(p.time_seconds, p.azimuth_deg) for p in self.heading_points]
        )


def load_scene(json_path):
    """从 JSON 文件载入场景。

    声源 WAV 的相对路径以 JSON 文件所在目录为基准解析。
    """
    json_path = os.path.abspath(json_path)
    with open(json_path, "r", encoding="utf-8") as handle:
        data = json.load(handle)

    base_dir = os.path.dirname(json_path)
    sources = [
        SourceSpec(
            name=str(item["name"]),
            wav_path=str(item["wav"]),
            azimuth_deg=float(item["azimuth_deg"]),
            distance_m=float(item["distance_m"]),
            gain_db=float(item.get("gain_db", 0.0)),
            offset_seconds=float(item.get("offset_seconds", 0.0)),
        )
        for item in data["sources"]
    ]
    heading_points = [
        HeadingPoint(
            time_seconds=float(item["time_seconds"]),
            azimuth_deg=float(item["azimuth_deg"]),
        )
        for item in data["headings"]
    ]
    config = SceneConfig(
        sample_rate=int(data["sample_rate"]),
        output_seconds=float(data["output_seconds"]),
        sources=sources,
        heading_points=heading_points,
        base_dir=base_dir,
        master_gain_db=float(data.get("master_gain_db", 0.0)),
        normalize=bool(data.get("normalize", False)),
        max_itd_seconds=float(data.get("max_itd_seconds", 0.00065)),
    )
    return config.validate()
