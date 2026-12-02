"""配置加载与命令行覆盖。

配置文件为 JSON（避免第三方依赖）。相对路径一律相对于配置文件所在目录
解析；没有配置文件时，相对路径相对于当前工作目录。
"""

from __future__ import annotations

import json
import os
import shutil
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Optional

from .errors import ConfigError

DEFAULT_CONFIG_NAME = "cuepack.json"

_VALID_POLICIES = ("pad", "trim")
_VALID_CUE_OVERLAP = ("mix", "error")


@dataclass
class CueDefaults:
    preset: str = "beep"
    freq: float = 880.0
    duration: float = 0.20
    gain: float = 0.85
    fade_ms: float = 6.0


@dataclass
class Config:
    video: Optional[str] = None
    table: Optional[str] = None
    out_dir: str = "cuepack_out"
    sample_rate: int = 48000
    channels: Any = 2  # 1 | 2 | "mono" | "stereo" | "source"
    default_pad_before: float = 1.0
    default_pad_after: float = 1.5
    # 靠近片头/片尾且余量超出源片时：pad=补静音保持版式，trim=裁切
    edge_policy: str = "pad"
    # 两条练习窗口相邻/重叠时：pad=裁掉冲突源段并补静音，trim=直接裁切
    adjacency_policy: str = "trim"
    adjacency_gap: float = 0.0  # 相邻成品源窗之间额外要求的最小间隔（秒）
    cue_overlap: str = "mix"  # 同一轨内多个提示音重叠：mix=混合，error=判该条失败
    cue: CueDefaults = field(default_factory=CueDefaults)
    ffmpeg_bin: Optional[str] = None
    ffprobe_bin: Optional[str] = None
    config_path: Optional[Path] = None

    # ---- 派生属性 -------------------------------------------------
    @property
    def base_dir(self) -> Path:
        """相对路径的解析基准：配置文件目录，否则当前工作目录。"""
        if self.config_path is not None:
            return self.config_path.parent.resolve()
        return Path.cwd().resolve()

    def resolve_path(self, p: Optional[str]) -> Optional[Path]:
        if p is None or p == "":
            return None
        path = Path(os.path.expanduser(str(p)))
        if not path.is_absolute():
            path = self.base_dir / path
        return path.resolve()

    @property
    def video_path(self) -> Optional[Path]:
        return self.resolve_path(self.video)

    @property
    def table_path(self) -> Optional[Path]:
        return self.resolve_path(self.table)

    @property
    def out_path(self) -> Path:
        out = Path(os.path.expanduser(self.out_dir))
        if not out.is_absolute():
            # 输出目录默认放在配置文件旁边，便于整个工作区一起搬走
            out = self.base_dir / out
        return out.resolve()

    @property
    def tracks_dir(self) -> Path:
        return self.out_path / "tracks"

    @property
    def state_path(self) -> Path:
        return self.out_path / "state.json"

    @property
    def manifest_csv_path(self) -> Path:
        return self.out_path / "manifest.csv"

    @property
    def manifest_json_path(self) -> Path:
        return self.out_path / "manifest.json"

    @property
    def plan_path(self) -> Path:
        return self.out_path / "plan.json"

    def output_channels(self, source_channels: Optional[int] = None) -> int:
        """把 channels 配置归一化成实际输出声道数。"""
        ch = self.channels
        if isinstance(ch, str):
            key = ch.strip().lower()
            if key in ("mono", "1"):
                return 1
            if key in ("stereo", "2"):
                return 2
            if key == "source":
                if not source_channels or source_channels < 1:
                    raise ConfigError("channels=\"source\" 但未能探测源视频声道数")
                return int(source_channels)
            raise ConfigError(f"channels 配置非法: {ch!r}（可选 1/2/mono/stereo/source）")
        ch = int(ch)
        if ch < 1 or ch > 32:
            raise ConfigError(f"channels 配置非法: {ch!r}")
        return ch

    def ffmpeg(self) -> str:
        bin_path = self.ffmpeg_bin or os.environ.get("CUEPACK_FFMPEG") or shutil.which("ffmpeg")
        if not bin_path or not Path(bin_path).exists() and not shutil.which(bin_path):
            raise ConfigError("找不到 ffmpeg，请安装或在配置中指定 ffmpeg_bin")
        return bin_path

    def ffprobe(self) -> str:
        bin_path = self.ffprobe_bin or os.environ.get("CUEPACK_FFPROBE") or shutil.which("ffprobe")
        if not bin_path:
            raise ConfigError("找不到 ffprobe，请安装 ffmpeg 或在配置中指定 ffprobe_bin")
        return bin_path

    def signature_payload(self) -> dict:
        """参与断点续跑失效判断的配置指纹（路径用解析后的绝对路径）。"""
        return {
            "tool": "cuepack",
            "sample_rate": self.sample_rate,
            "channels": self.channels,
            "default_pad_before": self.default_pad_before,
            "default_pad_after": self.default_pad_after,
            "edge_policy": self.edge_policy,
            "adjacency_policy": self.adjacency_policy,
            "adjacency_gap": self.adjacency_gap,
            "cue_overlap": self.cue_overlap,
            "cue": asdict_safe(self.cue),
        }


def asdict_safe(obj) -> dict:
    if hasattr(obj, "__dataclass_fields__"):
        return {k: asdict_safe(v) for k, v in getattr(obj, "__dict__", {}).items()}
    return obj


def _coerce_float(data: dict, key: str, default: float) -> float:
    if key not in data or data[key] is None or data[key] == "":
        return default
    try:
        return float(data[key])
    except (TypeError, ValueError) as exc:
        raise ConfigError(f"配置项 {key} 必须是数字，收到 {data[key]!r}") from exc


def _coerce_int(data: dict, key: str, default: int) -> int:
    if key not in data or data[key] is None or data[key] == "":
        return default
    try:
        return int(data[key])
    except (TypeError, ValueError) as exc:
        raise ConfigError(f"配置项 {key} 必须是整数，收到 {data[key]!r}") from exc


def config_from_dict(data: dict, config_path: Optional[Path] = None) -> Config:
    if not isinstance(data, dict):
        raise ConfigError("配置文件顶层必须是 JSON 对象")
    cue_data = data.get("cue") or {}
    if not isinstance(cue_data, dict):
        raise ConfigError("配置项 cue 必须是对象")
    cue_defaults = CueDefaults(
        preset=str(cue_data.get("preset", "beep")),
        freq=_coerce_float(cue_data, "freq", 880.0),
        duration=_coerce_float(cue_data, "duration", 0.20),
        gain=_coerce_float(cue_data, "gain", 0.85),
        fade_ms=_coerce_float(cue_data, "fade_ms", 6.0),
    )
    edge_policy = str(data.get("edge_policy", "pad")).strip().lower()
    adjacency_policy = str(data.get("adjacency_policy", "trim")).strip().lower()
    cue_overlap = str(data.get("cue_overlap", "mix")).strip().lower()
    if edge_policy not in _VALID_POLICIES:
        raise ConfigError(f"edge_policy 只能是 pad/trim，收到 {edge_policy!r}")
    if adjacency_policy not in _VALID_POLICIES:
        raise ConfigError(f"adjacency_policy 只能是 pad/trim，收到 {adjacency_policy!r}")
    if cue_overlap not in _VALID_CUE_OVERLAP:
        raise ConfigError(f"cue_overlap 只能是 mix/error，收到 {cue_overlap!r}")
    channels = data.get("channels", 2)
    if isinstance(channels, str):
        channels = channels.strip()
    return Config(
        video=data.get("video"),
        table=data.get("table"),
        out_dir=str(data.get("out_dir", "cuepack_out")),
        sample_rate=_coerce_int(data, "sample_rate", 48000),
        channels=channels,
        default_pad_before=_coerce_float(data, "default_pad_before", 1.0),
        default_pad_after=_coerce_float(data, "default_pad_after", 1.5),
        edge_policy=edge_policy,
        adjacency_policy=adjacency_policy,
        adjacency_gap=_coerce_float(data, "adjacency_gap", 0.0),
        cue_overlap=cue_overlap,
        cue=cue_defaults,
        ffmpeg_bin=data.get("ffmpeg_bin"),
        ffprobe_bin=data.get("ffprobe_bin"),
        config_path=config_path,
    )


def load_config(path: str | os.PathLike[str] | None) -> Config:
    if path is None:
        return Config()
    p = Path(path).resolve()
    if not p.is_file():
        raise ConfigError(f"配置文件不存在: {p}")
    try:
        data = json.loads(p.read_text(encoding="utf-8-sig"))
    except json.JSONDecodeError as exc:
        raise ConfigError(f"配置文件不是合法 JSON: {p}: {exc}") from exc
    return config_from_dict(data, config_path=p)


def apply_cli_overrides(cfg: Config, args: Any) -> Config:
    """用命令行参数覆盖配置（仅覆盖显式给出的项）。"""
    changes: dict[str, Any] = {}
    for key in ("video", "table", "out_dir", "edge_policy", "adjacency_policy"):
        val = getattr(args, key, None)
        if val is not None:
            changes[key] = val
    if getattr(args, "sample_rate", None):
        changes["sample_rate"] = int(args.sample_rate)
    if getattr(args, "channels", None):
        changes["channels"] = args.channels
    if changes:
        cfg = replace(cfg, **changes)
    return cfg
