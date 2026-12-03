"""路由配置的加载与校验。

配置为 JSON，顶层字段::

    {
      "input":  "in.wav",            # 立体声 PCM WAV
      "output": "out.rendered.wav",  # 不允许与输入或任何响应同路径
      "block_size": 8192,            # 可选，I/O 处理块（帧数）
      "tail_mode": "full",           # full=保留完整尾部 | original=原片长度
      "on_clip": "error",            # error=报错 | attenuate=整段统一降增益
      "routes": [
        {"name": "L->L", "input_channel": "L", "output_channel": "L",
         "response": "ll.wav", "delay_samples": 0, "gain": 1.0},
        ...
      ]
    }

增益可用线性值 "gain": 0.5，也可用分贝 "gain_db": -3.0（二者互斥）。
delay_samples 必须是非负整数。enabled=false（或 "skip": true）可跳过该路，
跳过时不打开、不核对对应响应文件。
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field

from .errors import ConfigError

CHANNELS = ("L", "R")
TAIL_MODES = ("full", "original")
ON_CLIP = ("error", "attenuate")
DEFAULT_BLOCK_SIZE = 8192


@dataclass
class RouteSpec:
    name: str
    input_channel: str          # "L" / "R"
    output_channel: str         # "L" / "R"
    response_path: str | None   # 相对配置文件目录；跳过时为 None
    delay_samples: int = 0
    gain: float = 1.0
    enabled: bool = True
    raw: dict = field(default_factory=dict)

    @property
    def input_index(self) -> int:
        return CHANNELS.index(self.input_channel)

    @property
    def output_index(self) -> int:
        return CHANNELS.index(self.output_channel)

    @property
    def label(self) -> str:
        if self.input_channel and self.output_channel:
            return f"{self.name}({self.input_channel}->{self.output_channel})"
        return self.name


@dataclass
class RenderConfig:
    config_path: str
    input_path: str
    output_path: str
    block_size: int
    tail_mode: str
    on_clip: str
    routes: list[RouteSpec]

    @property
    def base_dir(self) -> str:
        return os.path.dirname(os.path.abspath(self.config_path))

    def resolve(self, path: str) -> str:
        return path if os.path.isabs(path) else os.path.normpath(
            os.path.join(self.base_dir, path)
        )

    @property
    def active_routes(self) -> list[RouteSpec]:
        return [r for r in self.routes if r.enabled]


def _as_channel(value, route: str | None, field_name: str) -> str:
    if not isinstance(value, str) or value not in CHANNELS:
        raise ConfigError(
            f"{field_name} 必须是 'L' 或 'R'，收到 {value!r}", route=route
        )
    return value


def _parse_route(raw: dict, index: int) -> RouteSpec:
    if not isinstance(raw, dict):
        raise ConfigError(f"routes[{index}] 必须是对象，收到 {type(raw).__name__}")
    name = raw.get("name") or f"route{index + 1}"
    if not isinstance(name, str):
        raise ConfigError("name 必须是字符串", route=str(index))
    route = name

    enabled = raw.get("enabled", True)
    if "skip" in raw:
        if not isinstance(raw["skip"], bool):
            raise ConfigError("skip 必须是布尔值", route=route)
        enabled = not raw["skip"]
    if not isinstance(enabled, bool):
        raise ConfigError("enabled 必须是布尔值", route=route)

    in_raw = raw.get("input_channel")
    out_raw = raw.get("output_channel")
    if enabled:
        in_ch = _as_channel(in_raw, route, "input_channel")
        out_ch = _as_channel(out_raw, route, "output_channel")
    else:
        # 跳过的路由允许省略声道；写了就必须合法，省略则留空（不编造）
        in_ch = _as_channel(in_raw, route, "input_channel") if in_raw else ""
        out_ch = _as_channel(out_raw, route, "output_channel") if out_raw else ""

    delay = raw.get("delay_samples", 0)
    if isinstance(delay, bool) or not isinstance(delay, int) or delay < 0:
        raise ConfigError(
            f"delay_samples 必须是非负整数，收到 {raw.get('delay_samples')!r}",
            route=route,
        )

    if "gain" in raw and "gain_db" in raw:
        raise ConfigError("gain 与 gain_db 互斥，只能指定一个", route=route)
    if "gain" in raw:
        gain = raw["gain"]
        if isinstance(gain, bool) or not isinstance(gain, (int, float)):
            raise ConfigError(f"gain 必须是数值，收到 {gain!r}", route=route)
        gain = float(gain)
    elif "gain_db" in raw:
        gdb = raw["gain_db"]
        if isinstance(gdb, bool) or not isinstance(gdb, (int, float)):
            raise ConfigError(
                f"gain_db 必须是数值，收到 {gdb!r}", route=route
            )
        gain = 10.0 ** (float(gdb) / 20.0)
    else:
        gain = 1.0
    if gain == float("inf") or gain == float("-inf") or gain != gain:
        raise ConfigError("增益不能是 inf 或 NaN", route=route)

    response = raw.get("response")
    if enabled:
        if not isinstance(response, str) or not response:
            raise ConfigError(
                "启用的路由必须提供单声道响应文件 response", route=route
            )
    elif response is not None and not isinstance(response, str):
        raise ConfigError("response 必须是路径字符串", route=route)

    return RouteSpec(
        name=name,
        input_channel=in_ch,
        output_channel=out_ch,
        response_path=response if (enabled and response) else None,
        delay_samples=delay,
        gain=gain,
        enabled=enabled,
        raw=raw,
    )


def load_config(path: str) -> RenderConfig:
    """读取并校验配置；所有路径解析为相对配置文件目录的绝对路径。"""
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except FileNotFoundError:
        raise ConfigError(f"配置文件不存在: {path}")
    except json.JSONDecodeError as exc:
        raise ConfigError(f"配置文件不是合法 JSON: {exc}")

    if not isinstance(data, dict):
        raise ConfigError("配置顶层必须是 JSON 对象")

    for required in ("input", "output"):
        if not isinstance(data.get(required), str) or not data[required]:
            raise ConfigError(f"顶层字段 {required} 必须是非空路径字符串")

    block_size = data.get("block_size", DEFAULT_BLOCK_SIZE)
    if (isinstance(block_size, bool) or not isinstance(block_size, int)
            or block_size <= 0):
        raise ConfigError(
            f"block_size 必须是正整数，收到 {block_size!r}"
        )

    tail_mode = data.get("tail_mode", "full")
    if tail_mode not in TAIL_MODES:
        raise ConfigError(
            f"tail_mode 必须是 {TAIL_MODES} 之一，收到 {tail_mode!r}"
        )
    on_clip = data.get("on_clip", "error")
    if on_clip not in ON_CLIP:
        raise ConfigError(
            f"on_clip 必须是 {ON_CLIP} 之一，收到 {on_clip!r}"
        )

    raw_routes = data.get("routes", [])
    if not isinstance(raw_routes, list) or not raw_routes:
        raise ConfigError("routes 必须是非空数组（需要跳过全部路由时逐条 enabled=false）")
    routes = [_parse_route(item, i) for i, item in enumerate(raw_routes)]

    cfg = RenderConfig(
        config_path=os.path.abspath(path),
        input_path="",
        output_path="",
        block_size=block_size,
        tail_mode=tail_mode,
        on_clip=on_clip,
        routes=routes,
    )
    cfg.input_path = cfg.resolve(data["input"])
    cfg.output_path = cfg.resolve(data["output"])

    # 输出不得覆盖输入或任何响应文件
    protected = {cfg.input_path}
    for r in cfg.active_routes:
        resp = cfg.resolve(r.response_path)  # type: ignore[arg-type]
        if resp in protected:
            raise ConfigError(
                f"响应文件 {resp} 与其他输入文件路径重复", route=r.name
            )
        protected.add(resp)
    if cfg.output_path in protected:
        raise ConfigError(
            f"输出路径 {cfg.output_path} 与输入或响应文件相同，"
            "渲染器不会覆盖原片"
        )
    return cfg
