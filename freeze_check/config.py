"""配置加载与校验。

配置为 JSON，全部字段可选；命令行参数对同名字段有最高优先级。
时间支持秒数（``12.5``）或 ``HH:MM:SS(.mmm)``；
坐标支持像素整数（``[x0, y0, x1, y1]``）或比例（``"0.1,0.1,0.9,0.9"``）。
"""

from __future__ import annotations

import fnmatch
import json
from dataclasses import dataclass, field

from .errors import ConfigError


@dataclass
class IgnoreWindow:
    start: float
    end: float
    reason: str = ""

    def contains(self, t: float) -> bool:
        return self.start <= t < self.end


@dataclass
class ScanConfig:
    # 相邻帧平均绝对差低于该值即视为“画面没动”（0~255 灰度量纲）
    tolerance: float = 2.0
    # 短于该时长的静止段不进报告（秒）
    min_duration: float = 0.5
    # 差异分析画面的宽度（像素），越小越快
    analysis_width: int = 96
    # 核对图单帧宽度
    contact_frame_width: int = 320
    # 检查区域：None=全画面；否则 (x0,y0,x1,y1)，归一化或像素
    region: tuple[float, float, float, float] | None = None
    region_is_normalized: bool = True
    ignore_windows: list[IgnoreWindow] = field(default_factory=list)
    # 按文件名（basename，支持 *? 通配）覆盖忽略时段
    file_overrides: dict[str, list[IgnoreWindow]] = field(default_factory=dict)

    def ignores_for(self, path: str) -> list[IgnoreWindow]:
        import os
        name = os.path.basename(path)
        result = list(self.ignore_windows)
        for pattern, windows in self.file_overrides.items():
            if fnmatch.fnmatch(name, pattern):
                result.extend(windows)
        result.sort(key=lambda w: w.start)
        return _merge_windows(result)

    def pixel_region(self, src_w: int, src_h: int):
        if self.region is None:
            return None
        x0, y0, x1, y1 = self.region
        if self.region_is_normalized:
            x0, x1 = x0 * src_w, x1 * src_w
            y0, y1 = y0 * src_h, y1 * src_h
        x0 = max(0, min(src_w - 1, int(round(x0))))
        x1 = max(x0 + 1, min(src_w, int(round(x1))))
        y0 = max(0, min(src_h - 1, int(round(y0))))
        y1 = max(y0 + 1, min(src_h, int(round(y1))))
        return x0, y0, x1 - x0, y1 - y0


def parse_timecode(value) -> float:
    """``12.5`` / ``"12.5"`` / ``"00:01:02.500"`` → 秒。"""
    if isinstance(value, (int, float)):
        return float(value)
    if not isinstance(value, str):
        raise ConfigError(f"无法识别的时间值：{value!r}")
    text = value.strip()
    if ":" not in text:
        try:
            return float(text)
        except ValueError as exc:
            raise ConfigError(f"无法识别的时间值：{value!r}") from exc
    parts = text.split(":")
    if len(parts) > 3:
        raise ConfigError(f"时间格式应为 HH:MM:SS：{value!r}")
    try:
        nums = [float(p) for p in parts]
    except ValueError as exc:
        raise ConfigError(f"时间格式应为 HH:MM:SS：{value!r}") from exc
    seconds = nums[-1] + nums[-2] * 60
    if len(nums) == 3:
        seconds += nums[0] * 3600
    return seconds


def _parse_region(value) -> tuple[tuple[float, float, float, float], bool]:
    percent = False
    if isinstance(value, str):
        text = value.strip()
        percent = "%" in text
        try:
            coords = tuple(float(p.strip().replace("%", "")) for p in text.split(","))
        except ValueError as exc:
            raise ConfigError(f"检查区域格式应为 x0,y0,x1,y1：{value!r}") from exc
        # 百分比写法（0~100）换算到 0~1 归一化
        if percent:
            coords = tuple(v / 100.0 for v in coords)
    else:
        if not isinstance(value, (list, tuple)) or len(value) != 4:
            raise ConfigError("检查区域必须是 4 个数 [x0, y0, x1, y1]")
        coords = tuple(float(v) for v in value)
    if len(coords) != 4:
        raise ConfigError("检查区域必须是 4 个数 [x0, y0, x1, y1]")
    x0, y0, x1, y1 = coords
    if not (x1 > x0 and y1 > y0):
        raise ConfigError(f"检查区域宽高必须为正：{coords}")
    # 统一规则：百分比写法，或所有坐标都落在 0~1 内 → 归一化；否则按像素
    normalized = percent or all(0.0 <= v <= 1.0 for v in coords)
    if normalized and not (0 <= x0 < 1 and 0 <= y0 < 1 and x1 <= 1 and y1 <= 1):
        raise ConfigError(f"归一化检查区域必须落在 0~1 之间：{coords}")
    return coords, normalized


def _parse_ignore(items) -> list[IgnoreWindow]:
    windows = []
    for item in items or []:
        if not isinstance(item, dict) or "start" not in item or "end" not in item:
            raise ConfigError(f"忽略时段需包含 start/end：{item!r}")
        start, end = parse_timecode(item["start"]), parse_timecode(item["end"])
        if end <= start:
            raise ConfigError(f"忽略时段 end 必须晚于 start：{item!r}")
        windows.append(IgnoreWindow(start, end, str(item.get("reason", ""))))
    return _merge_windows(windows)


def _merge_windows(windows: list[IgnoreWindow]) -> list[IgnoreWindow]:
    if not windows:
        return []
    windows = sorted(windows, key=lambda w: w.start)
    merged = [windows[0]]
    for win in windows[1:]:
        last = merged[-1]
        if win.start <= last.end:
            reason = "; ".join(filter(None, [last.reason, win.reason]))
            merged[-1] = IgnoreWindow(last.start, max(last.end, win.end), reason)
        else:
            merged.append(win)
    return merged


def load_config(path: str | None) -> ScanConfig:
    if path is None:
        return ScanConfig()
    try:
        with open(path, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
    except FileNotFoundError as exc:
        raise ConfigError(f"配置文件不存在：{path}") from exc
    except json.JSONDecodeError as exc:
        raise ConfigError(f"配置文件不是合法 JSON：{exc}") from exc
    if not isinstance(raw, dict):
        raise ConfigError("配置文件顶层必须是对象")

    cfg = ScanConfig()
    known = {
        "tolerance", "min_duration", "analysis_width",
        "contact_frame_width", "region", "ignore", "file_ignore",
    }
    unknown = set(raw) - known
    if unknown:
        raise ConfigError(f"配置含未知字段：{sorted(unknown)}")

    if "tolerance" in raw:
        cfg.tolerance = float(raw["tolerance"])
        if not 0 <= cfg.tolerance <= 255:
            raise ConfigError("tolerance 必须在 0~255 之间")
    if "min_duration" in raw:
        cfg.min_duration = parse_timecode(raw["min_duration"])
        if cfg.min_duration < 0:
            raise ConfigError("min_duration 不能为负")
    if "analysis_width" in raw:
        cfg.analysis_width = int(raw["analysis_width"])
        if cfg.analysis_width < 16:
            raise ConfigError("analysis_width 至少 16")
    if "contact_frame_width" in raw:
        cfg.contact_frame_width = int(raw["contact_frame_width"])
        if cfg.contact_frame_width < 64:
            raise ConfigError("contact_frame_width 至少 64")
    if "region" in raw and raw["region"] is not None:
        cfg.region, cfg.region_is_normalized = _parse_region(raw["region"])
    cfg.ignore_windows = _parse_ignore(raw.get("ignore"))

    overrides: dict[str, list[IgnoreWindow]] = {}
    for entry in raw.get("file_ignore", []) or []:
        if not isinstance(entry, dict) or "match" not in entry:
            raise ConfigError(f"file_ignore 条目需包含 match 与 ignore：{entry!r}")
        overrides[str(entry["match"])] = _parse_ignore(entry.get("ignore"))
    cfg.file_overrides = overrides
    return cfg
