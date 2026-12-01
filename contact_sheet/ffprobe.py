"""调用本机 ffprobe/ffmpeg, 建立源片的真实帧表。

核心事实: 接触表的落帧必须以**源片实际帧的呈现时间 (PTS)** 为准,
不能假设固定帧率 —— 后期特效片常见 VFR / 可变帧率 / 时间戳跳变。
ffprobe ``-show_frames`` 按解码/呈现顺序给出每帧的 pts_time;
我们再按 PTS 排序并赋予 0 基帧序号, 该序号与 ffmpeg ``select=eq(n,N)``
中过滤器看到的帧序号一致 (端到端测试用烧录帧号 + 母版像素比对验证)。
"""

from __future__ import annotations

import json
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence


class ToolError(RuntimeError):
    pass


def find_tool(name: str, env_var: Optional[str] = None) -> str:
    """查找可执行文件; 环境变量 (如 FFMPEG) 或 PATH 优先。"""
    if env_var:
        exe = __import__("os").environ.get(env_var)
        if exe:
            p = Path(exe)
            if p.is_file() and _executable(p):
                return str(p)
            found = shutil.which(exe)
            if found:
                return found
    found = shutil.which(name)
    if found:
        return found
    raise ToolError(
        f"找不到 {name}; 请安装 ffmpeg 并放入 PATH, 或用环境变量 "
        f"{env_var or name.upper()} 指定路径")


def _executable(p: Path) -> bool:
    import os
    return os.access(p, os.X_OK)


def run_command(cmd: Sequence[str], timeout: Optional[float] = None,
                check: bool = True) -> subprocess.CompletedProcess:
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True,
                              timeout=timeout)
    except FileNotFoundError as exc:
        raise ToolError(f"命令不存在: {cmd[0]}") from exc
    except subprocess.TimeoutExpired as exc:
        raise ToolError(f"命令超时 ({timeout}s): {' '.join(cmd[:2])}...") from exc
    if check and proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "").strip()[-1200:]
        raise ToolError(f"命令失败 ({proc.returncode}): {' '.join(cmd[:3])}...\n{tail}")
    return proc


@dataclass
class Frame:
    index: int          # 按 PTS 排序后的 0 基帧序号 (即 select eq(n,...) 的 n)
    pts: float          # 呈现时间 (秒, ffprobe pts_time 时钟)
    duration: Optional[float] = None  # 帧持续时间 (秒, 若 ffprobe 给出)
    key_frame: bool = False
    pict_type: str = ""
    width: Optional[int] = None
    height: Optional[int] = None


@dataclass
class VideoInfo:
    path: str
    width: int
    height: int
    codec: str = ""
    pix_fmt: str = ""
    r_frame_rate: Optional[float] = None   # 基线上的标称帧率 (可能是 VFR 的峰值)
    avg_frame_rate: Optional[float] = None
    time_base: Optional[float] = None
    start_time: float = 0.0
    duration: Optional[float] = None      # 容器/流声明时长
    frame_count_reported: Optional[int] = None
    frames: List[Frame] = field(default_factory=list)

    @property
    def frame_count(self) -> int:
        return len(self.frames)

    @property
    def computed_avg_fps(self) -> Optional[float]:
        """按实际帧 PTS 跨度推算的平均帧率 (VFR 时比流元数据可靠)。"""
        if len(self.frames) >= 2:
            span = self.frames[-1].pts - self.frames[0].pts
            if span > 0:
                return (len(self.frames) - 1) / span
        return None

    def to_summary(self) -> Dict[str, Any]:
        return {
            "path": self.path,
            "width": self.width,
            "height": self.height,
            "codec": self.codec,
            "pix_fmt": self.pix_fmt,
            "r_frame_rate": self.r_frame_rate,
            "avg_frame_rate": self.avg_frame_rate,
            "computed_avg_fps": self.computed_avg_fps,
            "time_base": self.time_base,
            "start_time": self.start_time,
            "duration": self.duration,
            "frame_count": self.frame_count,
            "frame_count_reported": self.frame_count_reported,
            "first_pts": self.frames[0].pts if self.frames else None,
            "last_pts": self.frames[-1].pts if self.frames else None,
        }


def parse_rate(text: Optional[str]) -> Optional[float]:
    if not text or text in ("0/0", "N/A"):
        return None
    try:
        if "/" in text:
            num, den = text.split("/", 1)
            den_f = float(den)
            if den_f == 0:
                return None
            return float(num) / den_f
        return float(text)
    except (ValueError, ZeroDivisionError):
        return None


def probe_video(source: Union[str, Path], ffprobe_bin: Optional[str] = None,
                timeout: float = 600.0) -> VideoInfo:
    """用 ffprobe 读取流信息并枚举全部视频帧。"""
    ffprobe = ffprobe_bin or find_tool("ffprobe", "FFPROBE")
    source = str(source)
    cmd = [
        ffprobe, "-v", "error",
        "-select_streams", "v:0",
        "-show_entries",
        "stream=index,codec_name,width,height,pix_fmt,r_frame_rate,avg_frame_rate,"
        "time_base,start_time,duration,nb_frames:format=duration",
        "-show_frames",
        "-show_entries",
        "frame=pts,pts_time,best_effort_timestamp_time,pkt_duration_time,"
        "duration_time,key_frame,pict_type,width,height",
        "-of", "json",
        source,
    ]
    proc = run_command(cmd, timeout=timeout)
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise ToolError(f"ffprobe 输出无法解析: {exc}\n{proc.stdout[:500]}") from exc

    streams = data.get("streams") or []
    if not streams:
        raise ToolError(f"源片没有视频流: {source}")
    st = streams[0]
    fmt = data.get("format") or {}

    def _float(v: Any) -> Optional[float]:
        try:
            if v is None or v == "N/A":
                return None
            return float(v)
        except (TypeError, ValueError):
            return None

    info = VideoInfo(
        path=source,
        width=int(st.get("width") or 0),
        height=int(st.get("height") or 0),
        codec=str(st.get("codec_name") or ""),
        pix_fmt=str(st.get("pix_fmt") or ""),
        r_frame_rate=parse_rate(st.get("r_frame_rate")),
        avg_frame_rate=parse_rate(st.get("avg_frame_rate")),
        time_base=parse_rate(st.get("time_base")),
        start_time=_float(st.get("start_time")) or 0.0,
        duration=_float(st.get("duration")) or _float(fmt.get("duration")),
        frame_count_reported=int(st["nb_frames"]) if st.get("nb_frames") not in (None, "N/A") else None,
    )

    raw_frames = data.get("frames") or []
    parsed: List[Frame] = []
    for order, fr in enumerate(raw_frames):
        pts = _float(fr.get("pts_time"))
        if pts is None:
            pts = _float(fr.get("best_effort_timestamp_time"))
        if pts is None:
            # 退回 pts * time_base
            pts_val = _float(fr.get("pts"))
            tb = info.time_base
            if pts_val is not None and tb is not None:
                pts = pts_val * tb
        if pts is None:
            continue
        dur = _float(fr.get("duration_time")) or _float(fr.get("pkt_duration_time"))
        parsed.append(Frame(
            index=-1,  # 排序后分配
            pts=pts,
            duration=dur if dur and dur > 0 else None,
            key_frame=str(fr.get("key_frame")) == "1",
            pict_type=str(fr.get("pict_type") or ""),
            width=int(fr["width"]) if fr.get("width") else None,
            height=int(fr["height"]) if fr.get("height") else None,
        ))
    if not parsed:
        raise ToolError(f"ffprobe 未枚举到任何帧: {source}")
    # 按呈现时间排序; 相同 PTS 保持解码顺序 (稳定排序)。
    parsed.sort(key=lambda f: f.pts)
    for i, fr in enumerate(parsed):
        fr.index = i
    info.frames = parsed
    return info


@dataclass
class FrameTable:
    """帧边界表: 帧 i 的呈现区间为 ``[pts_i, end_i)``。"""

    info: VideoInfo

    @property
    def pts(self) -> List[float]:
        return [f.pts for f in self.info.frames]

    def tail_end(self) -> float:
        """最后一帧的画面边界终点。"""
        frames = self.info.frames
        last = frames[-1]
        if last.duration:
            return last.pts + last.duration
        if self.info.duration and self.info.duration > last.pts:
            return self.info.duration
        deltas = [frames[i + 1].pts - frames[i].pts
                  for i in range(len(frames) - 1) if frames[i + 1].pts > frames[i].pts]
        if deltas:
            deltas.sort()
            median = deltas[len(deltas) // 2]
            return last.pts + median
        if self.info.avg_frame_rate and self.info.avg_frame_rate > 0:
            return last.pts + 1.0 / self.info.avg_frame_rate
        return last.pts + 1.0 / 30.0

    def interval_end(self, i: int) -> float:
        frames = self.info.frames
        if i + 1 < len(frames):
            return frames[i + 1].pts
        return self.tail_end()

    def pts_deltas(self) -> List[Dict[str, Any]]:
        """相邻帧 PTS 间隔 (用于发现 VFR 变速 / 时间戳断点)。"""
        frames = self.info.frames
        out: List[Dict[str, Any]] = []
        for i in range(len(frames) - 1):
            d = frames[i + 1].pts - frames[i].pts
            out.append({"after_frame": frames[i].index,
                        "from_pts": frames[i].pts,
                        "to_pts": frames[i + 1].pts,
                        "delta": d})
        return out
