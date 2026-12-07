#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""subfix — 本地字幕时长校验与调整建议工具。

读入 SRT 字幕和毫秒单位的镜头切点表, 按固定帧率(分数形式, 如 24000/1001)
把允许调整的字幕边界落到帧界, 校验最短显示帧数 / 每秒可读字符数 /
相邻字幕最短间隔, 必要时在输入给出的最大移动量内调整, 导出新的 SRT
和一份供剪辑逐项核对差值的报告(旧/新毫秒与帧位置)。

仅使用 Python 标准库, 无第三方依赖。
"""
from __future__ import annotations

import argparse
import json
import math
import re
import sys
from dataclasses import dataclass, field
from fractions import Fraction


# ---------------------------------------------------------------- 帧率换算

def round_half_up(x: Fraction) -> int:
    """四舍五入到最近整数(半值向上)。全程用分数运算, 避免浮点漂移。"""
    return math.floor(x + Fraction(1, 2))


class FrameRate:
    """固定帧率, 分数形式(如 24000/1001)。"""

    def __init__(self, spec):
        m = re.fullmatch(r"\s*(\d+)\s*/\s*(\d+)\s*", str(spec))
        if not m:
            raise ValueError(f"帧率须为分数形式, 如 24000/1001, 得到: {spec!r}")
        self.num = int(m.group(1))
        self.den = int(m.group(2))
        if self.num <= 0 or self.den <= 0:
            raise ValueError("帧率分子分母必须为正整数")

    def __str__(self):
        return f"{self.num}/{self.den}"

    def ms_to_frame(self, ms: int) -> int:
        """毫秒 -> 最近的帧界(四舍五入)。"""
        return round_half_up(Fraction(ms * self.num, 1000 * self.den))

    def frame_to_ms(self, frame: int) -> int:
        """帧界 -> 毫秒, 与 ms_to_frame 同一四舍五入规则。"""
        return round_half_up(Fraction(frame * 1000 * self.den, self.num))


# ---------------------------------------------------------------- 配置

CHAR_METRIC_DESC = {
    "non_ws": "非空白字符数, 换行/空格不计, 简单标签不计",
    "all": "全部字符数, 换行不计, 简单标签不计",
}


@dataclass
class Config:
    fps: FrameRate
    min_frames: int            # 最短显示帧数
    cps: Fraction              # 每秒可读字符数
    min_gap_frames: int        # 相邻字幕最短间隔(帧)
    max_shift_frames: int      # 每条边界允许的最大移动量(帧)
    char_metric: str = "non_ws"
    cut_window_frames: int = 0   # 距切点多少帧内算"过近", 0 = 不检查
    cut_action: str = "snap"     # snap: 贴到切点; avoid: 移开 cut_avoid_frames 帧
    cut_avoid_frames: int = 0
    locked: frozenset = frozenset()         # 完全锁定的字幕序号(SRT 内序号)
    locked_starts: frozenset = frozenset()  # 只锁定开头
    locked_ends: frozenset = frozenset()    # 只锁定结尾


def load_config(path: str) -> Config:
    with open(path, "r", encoding="utf-8") as f:
        raw = json.load(f)
    missing = [k for k in ("fps", "min_frames", "cps", "min_gap_frames",
                           "max_shift_frames") if k not in raw]
    if missing:
        raise ValueError(f"配置缺少必填项: {', '.join(missing)}")

    char_metric = raw.get("char_metric", "non_ws")
    if char_metric not in CHAR_METRIC_DESC:
        raise ValueError(f"char_metric 只能是 {sorted(CHAR_METRIC_DESC)}, 得到: {char_metric!r}")
    cut_action = raw.get("cut_action", "snap")
    if cut_action not in ("snap", "avoid"):
        raise ValueError(f"cut_action 只能是 snap 或 avoid, 得到: {cut_action!r}")
    cut_avoid_frames = int(raw.get("cut_avoid_frames", 0))
    if cut_action == "avoid" and cut_avoid_frames <= 0:
        raise ValueError("cut_action=avoid 时 cut_avoid_frames 必须为正整数")

    locked_starts = {int(i) for i in raw.get("locked_starts", [])}
    locked_ends = {int(i) for i in raw.get("locked_ends", [])}
    for item in raw.get("locked_boundaries", []):
        side = item.get("side")
        if side == "start":
            locked_starts.add(int(item["index"]))
        elif side == "end":
            locked_ends.add(int(item["index"]))
        else:
            raise ValueError(f"locked_boundaries 的 side 只能是 start/end: {item!r}")

    cfg = Config(
        fps=FrameRate(raw["fps"]),
        min_frames=int(raw["min_frames"]),
        cps=Fraction(str(raw["cps"])),
        min_gap_frames=int(raw["min_gap_frames"]),
        max_shift_frames=int(raw["max_shift_frames"]),
        char_metric=char_metric,
        cut_window_frames=int(raw.get("cut_window_frames", 0)),
        cut_action=cut_action,
        cut_avoid_frames=cut_avoid_frames,
        locked=frozenset(int(i) for i in raw.get("locked", [])),
        locked_starts=frozenset(locked_starts),
        locked_ends=frozenset(locked_ends),
    )
    for name in ("min_frames", "min_gap_frames", "max_shift_frames", "cut_window_frames"):
        if getattr(cfg, name) < 0:
            raise ValueError(f"{name} 不能为负")
    if cfg.cps < 0:
        raise ValueError("cps 不能为负")
    return cfg


# ---------------------------------------------------------------- SRT 读写

TIME_RE = re.compile(r"(\d+):(\d{1,2}):(\d{1,2})[,.](\d{1,3})")
TAG_RE = re.compile(r"<[^>]+>")


def parse_time_ms(s: str) -> int:
    m = TIME_RE.search(s)
    if not m:
        raise ValueError(f"无法解析时间码: {s!r}")
    h, minute, sec, ms = m.groups()
    return ((int(h) * 60 + int(minute)) * 60 + int(sec)) * 1000 \
        + int(ms.ljust(3, "0"))


def format_time_ms(ms: int) -> str:
    ms = max(ms, 0)
    h, rem = divmod(ms, 3600000)
    minute, rem = divmod(rem, 60000)
    sec, milli = divmod(rem, 1000)
    return f"{h:02d}:{minute:02d}:{sec:02d},{milli:03d}"


@dataclass
class Subtitle:
    index: int                 # SRT 内序号
    start_ms: int
    end_ms: int
    lines: list                # 文本行, 原样保留(含换行)
    chars: int = 0
    need_frames: int = 0
    orig_s: int = 0            # 原始帧位置
    orig_e: int = 0
    s: int = 0                 # 求解后的帧位置
    e: int = 0
    lo_s: int = 0              # 移动量约束下的边界范围
    hi_s: int = 0
    lo_e: int = 0
    hi_e: int = 0
    locked_start: bool = False
    locked_end: bool = False
    failed: bool = False       # 无法在约束内满足, 保留原始受约束位置
    deficit: int = 0           # 失败时缺少的帧数
    manual: bool = False       # 需要人工确认
    notes: list = field(default_factory=list)   # 问题/调整记录
    infos: list = field(default_factory=list)   # 提示性信息(不算冲突)

    @property
    def frozen(self):
        # 完全锁定或已判定失败的句子位置不再变动
        return (self.locked_start and self.locked_end) or self.failed

    @property
    def shiftable(self):
        # 只有两边都未锁定的句子才能被整体挤压
        return not self.locked_start and not self.locked_end and not self.failed


def parse_srt(text: str) -> list:
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    subs = []
    for block in re.split(r"\n[ \t]*\n", text.strip("\n")):
        lines = block.split("\n")
        if not lines[0].strip():
            continue
        try:
            index = int(lines[0].strip())
        except ValueError:
            raise ValueError(f"SRT 块缺少序号行: {lines[0]!r}")
        if len(lines) < 2 or "-->" not in lines[1]:
            raise ValueError(f"字幕 #{index} 缺少时间行")
        left, right = lines[1].split("-->", 1)
        subs.append(Subtitle(index, parse_time_ms(left), parse_time_ms(right),
                             lines[2:]))
    return subs


def emit_srt(subs, fps: FrameRate) -> str:
    """导出 SRT。可调边界按帧界换算回毫秒; 锁定侧与失败句保留原始毫秒。
    文本与换行照原样输出。"""
    out = []
    for sub in subs:
        start_ms = sub.start_ms if (sub.locked_start or sub.failed) \
            else fps.frame_to_ms(sub.s)
        end_ms = sub.end_ms if (sub.locked_end or sub.failed) \
            else fps.frame_to_ms(sub.e)
        out.append(str(sub.index))
        out.append(f"{format_time_ms(start_ms)} --> {format_time_ms(end_ms)}")
        out.extend(sub.lines)
        out.append("")
    return "\n".join(out)


# ---------------------------------------------------------------- 切点表

def load_cuts(path: str) -> list:
    """切点表: JSON 数组 / {"cuts_ms": [...]} / 每行一个毫秒值的文本。"""
    with open(path, "r", encoding="utf-8") as f:
        s = f.read().strip()
    if s.startswith("[") or s.startswith("{"):
        data = json.loads(s)
        if isinstance(data, dict):
            data = data.get("cuts_ms", [])
        return [int(x) for x in data]
    cuts = []
    for line in s.splitlines():
        line = line.strip().rstrip(",")
        if not line:
            continue
        try:
            cuts.append(int(float(line)))
        except ValueError:
            continue  # 跳过表头等非数值行
    return cuts


# ---------------------------------------------------------------- 求解

def count_chars(lines, metric: str) -> int:
    text = TAG_RE.sub("", "".join(lines))  # 换行与简单标签不计
    if metric == "non_ws":
        return sum(1 for ch in text if not ch.isspace())
    return len(text)


def prepare(subs, cfg: Config):
    for sub in subs:
        sub.chars = count_chars(sub.lines, cfg.char_metric)
        need = cfg.min_frames
        if cfg.cps > 0:
            reading = math.ceil(Fraction(sub.chars) * cfg.fps.num
                                / (cfg.fps.den * cfg.cps))
            need = max(need, reading)
        sub.need_frames = need
        sub.orig_s = cfg.fps.ms_to_frame(sub.start_ms)
        sub.orig_e = cfg.fps.ms_to_frame(sub.end_ms)
        sub.s, sub.e = sub.orig_s, sub.orig_e
        shift = cfg.max_shift_frames
        sub.lo_s, sub.hi_s = sub.orig_s - shift, sub.orig_s + shift
        sub.lo_e, sub.hi_e = sub.orig_e - shift, sub.orig_e + shift
        sub.locked_start = sub.index in cfg.locked or sub.index in cfg.locked_starts
        sub.locked_end = sub.index in cfg.locked or sub.index in cfg.locked_ends
    known = {sub.index for sub in subs}
    unknown = [i for i in cfg.locked | cfg.locked_starts | cfg.locked_ends
               if i not in known]
    if unknown:
        raise ValueError(f"锁定列表引用了不存在的字幕序号: {sorted(unknown)}")


def try_place(sub, earliest: int, hard_e: int) -> bool:
    """在移动量约束 [lo, hi]、最早开始 earliest、最晚结束 hard_e 内放置。
    优先保持原位, 需要延长时优先在最大移动量内找位置。"""
    s_lo = sub.orig_s if sub.locked_start else max(sub.lo_s, 0)
    s_hi = sub.orig_s if sub.locked_start else sub.hi_s
    e_lo = sub.orig_e if sub.locked_end else sub.lo_e
    e_hi = sub.orig_e if sub.locked_end else hard_e
    s_lo2 = max(s_lo, earliest)
    if s_lo2 > s_hi or e_lo > e_hi:
        return False
    s_cap = min(s_hi, e_hi - sub.need_frames)
    if s_cap < s_lo2:
        return False
    s = sub.orig_s if sub.locked_start else min(max(sub.orig_s, s_lo2), s_cap)
    e = sub.orig_e if sub.locked_end else min(
        max(sub.orig_e, s + sub.need_frames, e_lo), e_hi)
    if e - s < sub.need_frames or e > e_hi:
        return False
    sub.s, sub.e = s, e
    return True


def backshift(placed, idx: int, amount: int, gap: int) -> int:
    """把 placed[idx] 整体提前至多 amount 帧, 不够时递归挤压更早的句子,
    即把互相挤占的一段连续范围放在一起评估。返回实际提前的帧数。"""
    done = 0
    while done < amount and idx >= 0:
        sub = placed[idx]
        if not sub.shiftable:
            break
        prev_end = placed[idx - 1].e if idx > 0 else None
        room = min(sub.s - max(sub.lo_s, 0), sub.e - max(sub.lo_e, 0))
        if prev_end is not None:
            room = min(room, sub.s - (prev_end + gap))
        room = max(room, 0)
        d = min(room, amount - done)
        if d > 0:
            sub.s -= d
            sub.e -= d
            done += d
            continue
        if idx == 0:
            break
        if backshift(placed, idx - 1, amount - done, gap) == 0:
            break
    return done


def check_locked(sub, earliest: int, cfg: Config):
    """锁定句保留原样, 但报告它本来就有的冲突。"""
    dur = sub.e - sub.s
    if dur < sub.need_frames:
        sub.notes.append(f"锁定句时长不足: 现有 {dur} 帧, 需要 {sub.need_frames} 帧")
        sub.manual = True
    if sub.s < earliest:
        sub.notes.append(f"锁定句与上一句间隔不足 {cfg.min_gap_frames} 帧")
        sub.manual = True
    if cfg.fps.frame_to_ms(sub.orig_s) != sub.start_ms \
            or cfg.fps.frame_to_ms(sub.orig_e) != sub.end_ms:
        sub.infos.append("锁定边界不在帧界上, 按原样导出")


def solve(subs, cfg: Config):
    gap = cfg.min_gap_frames
    placed = []
    for i, sub in enumerate(subs):
        # 下一句若已锁定, 其位置对本句是硬约束
        next_limit = None
        if i + 1 < len(subs) and subs[i + 1].frozen:
            next_limit = subs[i + 1].orig_s - gap
        hard_e = sub.hi_e if next_limit is None else min(sub.hi_e, next_limit)
        earliest = placed[-1].e + gap if placed else 0

        if sub.frozen:  # 完全锁定: 一律保留, 只报告
            sub.s, sub.e = sub.orig_s, sub.orig_e
            check_locked(sub, earliest, cfg)
            placed.append(sub)
            continue

        if not try_place(sub, earliest, hard_e):
            # 空间不够: 尝试把前面连续一段一起往前挪
            limit = min(sub.orig_s if sub.locked_start else sub.hi_s,
                        hard_e - sub.need_frames)
            if placed and limit >= 0:
                overflow = placed[-1].e - (limit - gap)
                if overflow > 0:
                    backshift(placed, len(placed) - 1, overflow, gap)
                earliest = placed[-1].e + gap
            if not try_place(sub, earliest, hard_e):
                # 确实无法同时满足: 保留原来的受约束部分, 报告缺了几帧,
                # 位置仍受前后句约束, 不与相邻句重叠
                sub.failed = True
                sub.manual = True
                s = sub.orig_s if sub.locked_start else max(sub.orig_s, earliest)
                e = sub.orig_e if sub.locked_end else min(sub.orig_e, hard_e)
                if e < s:
                    e = s
                sub.s, sub.e = s, e
                if s < earliest:
                    sub.notes.append(f"与上一句间隔不足 {gap} 帧")
                if next_limit is not None and e > next_limit:
                    sub.notes.append(f"与下一句(锁定)间隔不足 {gap} 帧")
                sub.deficit = max(0, sub.need_frames - (e - s))
                sub.notes.append(f"空间不足, 保留原始受约束位置, 缺 {sub.deficit} 帧")
        if not sub.failed:
            ds, de = sub.s - sub.orig_s, sub.e - sub.orig_e
            if ds or de:
                parts = []
                if ds:
                    parts.append(f"开头 {ds:+d} 帧")
                if de:
                    parts.append(f"结尾 {de:+d} 帧")
                sub.notes.append("调整: " + ", ".join(parts))
        placed.append(sub)


# ---------------------------------------------------------------- 切点规则

def nearest_cut(b: int, cuts, window: int, include_zero: bool):
    best = None
    for c in cuts:
        d = abs(b - c)
        if d == 0 and not include_zero:
            continue
        if d <= window and (best is None or d < abs(b - best)):
            best = c
    return best


def cut_candidate_ok(subs, i: int, side: str, cand: int, cfg: Config) -> bool:
    sub = subs[i]
    if cand < 0:
        return False
    if side == "start":
        if not (sub.lo_s <= cand <= sub.hi_s):
            return False
        if sub.e - cand < sub.need_frames:
            return False
        if i > 0 and subs[i - 1].e + cfg.min_gap_frames > cand:
            return False
    else:
        if not (sub.lo_e <= cand <= sub.hi_e):
            return False
        if cand - sub.s < sub.need_frames:
            return False
        if i + 1 < len(subs) and cand + cfg.min_gap_frames > subs[i + 1].s:
            return False
    return True


def apply_cut_rules(subs, cuts_ms, cfg: Config):
    """首尾离切点过近时, 按配置贴到切点或移开指定帧数。
    锁定/失败的句子只报告, 不移动。"""
    if cfg.cut_window_frames <= 0 or not cuts_ms:
        return
    cuts = sorted(cfg.fps.ms_to_frame(ms) for ms in cuts_ms)
    for i, sub in enumerate(subs):
        for side in ("start", "end"):
            b = sub.s if side == "start" else sub.e
            c = nearest_cut(b, cuts, cfg.cut_window_frames,
                            include_zero=(cfg.cut_action == "avoid"))
            if c is None:
                continue
            dist = b - c
            side_cn = "开头" if side == "start" else "结尾"
            locked = sub.locked_start if side == "start" else sub.locked_end
            if locked or sub.failed:
                sub.notes.append(
                    f"{side_cn}距切点(帧 {c})仅 {abs(dist)} 帧, 已锁定/失败, 保留")
                sub.manual = True
                continue
            cands = []
            if cfg.cut_action == "snap":
                cands.append((c, f"贴到切点(帧 {c})"))
                if cfg.cut_avoid_frames > 0:
                    alt = c - cfg.cut_avoid_frames if dist < 0 \
                        else c + cfg.cut_avoid_frames
                    cands.append((alt, f"自切点移开 {cfg.cut_avoid_frames} 帧"))
            else:
                alt = c - cfg.cut_avoid_frames if dist <= 0 \
                    else c + cfg.cut_avoid_frames
                cands.append((alt, f"自切点移开 {cfg.cut_avoid_frames} 帧"))
            for cand, desc in cands:
                if cut_candidate_ok(subs, i, side, cand, cfg):
                    if side == "start":
                        sub.s = cand
                    else:
                        sub.e = cand
                    sub.notes.append(f"{side_cn}{desc}")
                    break
            else:
                sub.notes.append(
                    f"{side_cn}距切点(帧 {c})仅 {abs(dist)} 帧, "
                    f"但在移动量/时长/间隔约束内无法调整, 需人工处理")
                sub.manual = True


# ---------------------------------------------------------------- 报告

STATUS_CN = {
    "adjusted": "已调整",
    "unchanged": "未变动",
    "locked": "锁定",
    "locked_conflict": "锁定(原有冲突)",
    "failed": "无法自动解决",
}


def sub_status(sub) -> str:
    if sub.failed:
        return "failed"
    if sub.locked_start and sub.locked_end:
        return "locked_conflict" if sub.notes else "locked"
    if sub.s != sub.orig_s or sub.e != sub.orig_e:
        return "adjusted"
    return "unchanged"


def new_ms(sub, cfg: Config):
    start_ms = sub.start_ms if (sub.locked_start or sub.failed) \
        else cfg.fps.frame_to_ms(sub.s)
    end_ms = sub.end_ms if (sub.locked_end or sub.failed) \
        else cfg.fps.frame_to_ms(sub.e)
    return start_ms, end_ms


def build_report(subs, cfg: Config, cuts_ms) -> dict:
    items = []
    for sub in subs:
        ns, ne = new_ms(sub, cfg)
        items.append({
            "index": sub.index,
            "status": sub_status(sub),
            "chars": sub.chars,
            "char_metric": cfg.char_metric,
            "need_frames": sub.need_frames,
            "old": {"start_ms": sub.start_ms, "end_ms": sub.end_ms,
                    "start_frame": sub.orig_s, "end_frame": sub.orig_e,
                    "duration_frames": sub.orig_e - sub.orig_s},
            "new": {"start_ms": ns, "end_ms": ne,
                    "start_frame": sub.s, "end_frame": sub.e,
                    "duration_frames": sub.e - sub.s},
            "deficit_frames": sub.deficit if sub.failed else 0,
            "manual": sub.manual,
            "notes": sub.notes,
            "infos": sub.infos,
        })
    return {
        "config": {
            "fps": str(cfg.fps),
            "min_frames": cfg.min_frames,
            "cps": float(cfg.cps),
            "min_gap_frames": cfg.min_gap_frames,
            "max_shift_frames": cfg.max_shift_frames,
            "char_metric": cfg.char_metric,
            "cut_window_frames": cfg.cut_window_frames,
            "cut_action": cfg.cut_action,
            "cut_avoid_frames": cfg.cut_avoid_frames,
        },
        "cuts_ms": cuts_ms,
        "subtitles": items,
        "manual_review": [it["index"] for it in items if it["manual"]],
    }


def build_text_report(subs, cfg: Config, cuts_ms) -> str:
    lines = [
        f"帧率 {cfg.fps} | 最短显示 {cfg.min_frames} 帧 | "
        f"可读 {float(cfg.cps):g} 字/秒 | 最小间隔 {cfg.min_gap_frames} 帧 | "
        f"最大移动 {cfg.max_shift_frames} 帧 | "
        f"字符口径 {cfg.char_metric}({CHAR_METRIC_DESC[cfg.char_metric]})",
        f"切点 {len(cuts_ms)} 个 | 字幕 {len(subs)} 句",
        "",
    ]
    for sub in subs:
        ns, ne = new_ms(sub, cfg)
        lines.append(
            f"#{sub.index} [{STATUS_CN[sub_status(sub)]}] "
            f"字符 {sub.chars}({cfg.char_metric}) 需 {sub.need_frames} 帧")
        lines.append(
            f"    旧 {sub.start_ms}-{sub.end_ms}ms  "
            f"帧 {sub.orig_s}-{sub.orig_e} ({sub.orig_e - sub.orig_s} 帧)")
        lines.append(
            f"    新 {ns}-{ne}ms  "
            f"帧 {sub.s}-{sub.e} ({sub.e - sub.s} 帧)")
        for note in sub.notes:
            lines.append(f"    备注: {note}")
        for info in sub.infos:
            lines.append(f"    提示: {info}")
    manual = [sub for sub in subs if sub.manual]
    lines.append("")
    if manual:
        lines.append(f"需要人工确认的句子 ({len(manual)}):")
        for sub in manual:
            for note in sub.notes:
                lines.append(f"  #{sub.index} {note}")
    else:
        lines.append("需要人工确认的句子: 无")
    return "\n".join(lines)


# ---------------------------------------------------------------- 入口

def main(argv=None) -> int:
    ap = argparse.ArgumentParser(
        description="本地字幕时长校验与调整建议工具")
    ap.add_argument("--srt", required=True, help="输入 SRT 文件")
    ap.add_argument("--cuts", required=True, help="镜头切点表(毫秒)")
    ap.add_argument("--config", required=True, help="规则配置 JSON")
    ap.add_argument("--out", required=True, help="输出 SRT 文件")
    ap.add_argument("--report-json", help="同时把报告写成 JSON")
    args = ap.parse_args(argv)

    try:
        cfg = load_config(args.config)
        with open(args.srt, "r", encoding="utf-8") as f:
            subs = parse_srt(f.read())
        cuts_ms = load_cuts(args.cuts)
        prepare(subs, cfg)
    except (ValueError, KeyError, json.JSONDecodeError) as exc:
        print(f"输入错误: {exc}", file=sys.stderr)
        return 2

    solve(subs, cfg)
    apply_cut_rules(subs, cuts_ms, cfg)

    with open(args.out, "w", encoding="utf-8") as f:
        f.write(emit_srt(subs, cfg.fps))

    report = build_report(subs, cfg, cuts_ms)
    print(build_text_report(subs, cfg, cuts_ms))
    if args.report_json:
        with open(args.report_json, "w", encoding="utf-8") as f:
            json.dump(report, f, ensure_ascii=False, indent=2)
    return 0


if __name__ == "__main__":
    sys.exit(main())
