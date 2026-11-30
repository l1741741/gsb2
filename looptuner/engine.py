"""循环接点引擎:候选搜索、实际重叠处理与不连续度量。

术语(均以源文件采样帧为单位):
  h        循环头位置(head),成品从这里开始
  t        循环尾位置(tail),源区间 [h, t) 决定成品长度 L = t - h
  O        重叠长度(overlap);源尾部 O 帧与源头部之后 O 帧做交叉淡化
  成品长度 L = t - h,与 O 无关;重叠只改变接缝附近 O 帧的混合方式

成品 loop 的构造(与"把成品逐次拼放"完全等价):
  loop[n] = src[h + n]                                  n < L - O
  loop[n] = (1-g) * src[h + n] + g * src[t + (n-(L-O))] L - O <= n < L
  其中 g 在重叠区内从 0 走到 1,保证 loop[0] == src[h] 不被覆盖、
  loop[L-1] 落在尾后材料 src[t+O-1] 上;拼放接缝两侧与单次循环取到同一对样本。
  要求 tail + O <= nframes(重叠区不能超出源文件)。
"""

from __future__ import annotations

import math
from dataclasses import asdict, dataclass, field

from .wavio import WavData

DB_FLOOR = -120.0

# 成本权重(对每声道计算后,候选取各声道最大值 —— 一侧接坏无法被另一侧掩盖)
W_JUMP = 0.40
W_MISMATCH = 0.40
W_LEVEL = 0.15
W_DIP = 0.05

# 默认质量门限(可被 CLI 覆盖)
DEFAULT_THRESHOLDS = {
    "max_jump": 0.05,        # 接缝两端样本跳变(归一化满刻度)
    "max_mismatch": 0.10,    # 重叠区首尾材料 RMS 差异(归一化)
    "max_level_db": 3.0,     # 接缝前后短时电平差(dB)
    "dip_db": 20.0,          # 重叠区内相对参考电平允许的最大跌落(dB)
    "silence_floor_db": -55.0,
}


@dataclass
class ChannelMetric:
    channel: int
    jump: float                       # |loop[L-1] - loop[0]|,归一化
    blend_mismatch: float             # 重叠区头/尾材料 RMS 差异,归一化
    pre_level_db: float               # 接缝前 20ms RMS 电平
    post_level_db: float              # 接缝后 20ms RMS 电平
    level_delta_db: float             # post - pre,正值=接缝后突响
    min_blend_level_db: float         # 重叠区内最低帧电平
    ref_level_db: float               # 参考电平(头尾窗口 100ms RMS 的较大者)
    peak: float                       # 成品中该声道峰值 |x|
    worst: str                        # 最明显的不连续类型
    worst_value: float                # 该类型的原始值
    head_ref_db: float
    tail_ref_db: float


@dataclass
class Candidate:
    id: str
    head: int
    tail: int
    overlap: int
    duration_frames: int
    duration_sec: float
    cost: float
    silent: bool
    eligible: bool
    reasons: list[str]
    channels: list[ChannelMetric] = field(default_factory=list)

    def to_dict(self) -> dict:
        d = asdict(self)
        return d


def rms(x: list[float], start: int = 0, length: int | None = None) -> float:
    if length is None:
        length = len(x) - start
    if length <= 0:
        return 0.0
    acc = 0.0
    end = start + length
    for i in range(start, end):
        v = x[i]
        acc += v * v
    return math.sqrt(acc / length)


def to_db(x: float) -> float:
    if x <= 1e-7:
        return DB_FLOOR
    return 20.0 * math.log10(x)


def frame_rms_db(x: list[float], start: int, length: int, frame: int, hop: int) -> list[float]:
    out = []
    if length <= 0:
        return out
    end = start + length
    pos = start
    while pos < end:
        n = min(frame, end - pos)
        out.append(to_db(rms(x, pos, n)))
        pos += hop
    return out


def _fade_gains(O: int, curve: str) -> list[tuple[float, float]]:
    """返回每个重叠位置的 (头部增益, 尾部增益),g 从 0 线性走到 1。"""

    gains = []
    if O <= 1:
        return [(0.5, 0.5)] * O
    for i in range(O):
        g = i / (O - 1)
        if curve == "linear":
            gains.append((1.0 - g, g))
        else:  # equal_power,默认
            ang = g * math.pi / 2.0
            gains.append((math.cos(ang), math.sin(ang)))
    return gains


def build_loop(src: WavData, head: int, tail: int, overlap: int, curve: str = "equal_power") -> list[list[float]]:
    """按实际重叠处理构建单圈成品,返回各声道 float 列表。

    成品保留源区间 [head, tail) 的全部 L = tail-head 帧;只把末尾 O 帧替换为
    交叉淡化:头材料(源 [L-O, L) 段)淡出、尾后材料(源 [tail, tail+O) 段)
    淡入。圈头 loop[0] == src[head] 不被覆盖,圈尾落在尾后材料上,
    因此成品逐次拼放时,接缝两侧与单次循环取到的是同一对样本。
    """

    L = tail - head
    if L <= 0:
        raise ValueError("tail 必须大于 head")
    if not (1 <= overlap <= L):
        raise ValueError("overlap 必须在 [1, 成品长度] 内")
    if tail + overlap > src.nframes:
        raise ValueError("重叠区超出源文件末尾(tail + overlap > nframes)")
    O = overlap
    gains = _fade_gains(O, curve)
    blend_start = L - O
    out_chs = []
    for ch in range(src.nchannels):
        s = src.channels[ch]
        out = s[head:tail]  # [0, L-O) 保持源样本;末尾 O 帧随后被淡化结果替换
        for i, (gh, gt) in enumerate(gains):
            n = blend_start + i
            out[n] = gh * s[head + n] + gt * s[tail + i]
        out_chs.append(out)
    return out_chs


def _worst(m: dict) -> tuple[str, float]:
    thr = DEFAULT_THRESHOLDS
    severities = [
        ("jump", m["jump"] / max(thr["max_jump"], 1e-9), m["jump"]),
        ("blend_mismatch", m["blend_mismatch"] / max(thr["max_mismatch"], 1e-9), m["blend_mismatch"]),
        ("level_delta", abs(m["level_delta_db"]) / max(thr["max_level_db"], 1e-9), m["level_delta_db"]),
        ("level_dip", max(0.0, m["ref_level_db"] - m["min_blend_level_db"] - thr["dip_db"]) / 30.0,
         m["ref_level_db"] - m["min_blend_level_db"]),
    ]
    name, _, raw = max(severities, key=lambda z: z[1])
    return name, raw


def score_processed(src: WavData, head: int, tail: int, overlap: int,
                    curve: str, loop_chs: list[list[float]] | None = None) -> Candidate:
    """对实际处理后的成品计算全部指标并生成候选(暂不赋 id、不做质量门限判定)。"""

    L = tail - head
    O = overlap
    if loop_chs is None:
        loop_chs = build_loop(src, head, tail, O, curve)
    fr = src.framerate
    win20 = max(1, fr // 50)                    # 20ms
    ref_len = max(1, fr // 10)                  # 100ms
    frame = max(1, fr // 100)                   # 10ms 帧
    hop = max(1, frame // 2)

    ch_metrics: list[ChannelMetric] = []
    costs = []
    any_voiced = False
    for ch in range(src.nchannels):
        s = src.channels[ch]
        loop = loop_chs[ch]

        jump = abs(loop[L - 1] - loop[0])

        # 头材料取圈头源段 [h, h+O),与尾后段 [t, t+O) 位置对齐比较
        h_seg = s[head: head + O]
        t_seg = s[tail: tail + O]
        mismatch = rms([a - b for a, b in zip(h_seg, t_seg)]) if O > 0 else 0.0

        pre_len = min(win20, L)
        pre = to_db(rms(loop, L - pre_len, pre_len))
        post = to_db(rms(loop, 0, pre_len))
        delta = post - pre

        blend_db = frame_rms_db(loop, L - O, O, frame, hop)
        min_blend = min(blend_db) if blend_db else DB_FLOOR

        h_ref = to_db(rms(s, head, min(ref_len, src.nframes - head)))
        t_start = max(0, tail - ref_len)
        t_ref = to_db(rms(s, t_start, tail - t_start))
        ref = max(h_ref, t_ref)
        if ref > DEFAULT_THRESHOLDS["silence_floor_db"]:
            any_voiced = True

        peak = 0.0
        for v in loop:
            av = abs(v)
            if av > peak:
                peak = av

        raw = {
            "jump": jump,
            "blend_mismatch": mismatch,
            "level_delta_db": delta,
            "ref_level_db": ref,
            "min_blend_level_db": min_blend,
        }
        worst_name, worst_val = _worst(raw)
        dip_excess = max(0.0, ref - min_blend - DEFAULT_THRESHOLDS["dip_db"])
        cost = (
            W_JUMP * jump
            + W_MISMATCH * mismatch
            + W_LEVEL * min(abs(delta), 60.0) / 60.0
            + W_DIP * min(dip_excess, 30.0) / 30.0
        )
        costs.append(cost)
        ch_metrics.append(ChannelMetric(
            channel=ch,
            jump=jump,
            blend_mismatch=mismatch,
            pre_level_db=round(pre, 2),
            post_level_db=round(post, 2),
            level_delta_db=round(delta, 2),
            min_blend_level_db=round(min_blend, 2),
            ref_level_db=round(ref, 2),
            peak=round(peak, 6),
            worst=worst_name,
            worst_value=round(worst_val, 6),
            head_ref_db=round(h_ref, 2),
            tail_ref_db=round(t_ref, 2),
        ))

    return Candidate(
        id="",
        head=head,
        tail=tail,
        overlap=O,
        duration_frames=L,
        duration_sec=L / fr,
        cost=round(max(costs), 6),
        silent=not any_voiced,
        eligible=False,
        reasons=[],
        channels=ch_metrics,
    )


def evaluate_eligibility(cand: Candidate, thr: dict) -> Candidate:
    """按门限判定候选是否可选;不可选时记录每个不满足的条件。"""

    reasons: list[str] = []
    if cand.silent:
        reasons.append("silent: 头尾窗口均低于静音门限,默认不参与可选列表")
    worst_jump = max(m.jump for m in cand.channels)
    worst_mismatch = max(m.blend_mismatch for m in cand.channels)
    worst_delta = max(abs(m.level_delta_db) for m in cand.channels)
    worst_dip = max(m.ref_level_db - m.min_blend_level_db for m in cand.channels)
    if worst_jump > thr["max_jump"]:
        reasons.append(f"jump: 最大接缝跳变 {worst_jump:.4f} > {thr['max_jump']}")
    if worst_mismatch > thr["max_mismatch"]:
        reasons.append(f"blend_mismatch: 重叠差异 {worst_mismatch:.4f} > {thr['max_mismatch']}")
    if worst_delta > thr["max_level_db"]:
        reasons.append(f"level_delta: 前后电平差 {worst_delta:.2f}dB > {thr['max_level_db']}dB")
    if worst_dip > thr["dip_db"]:
        reasons.append(f"level_dip: 重叠区跌落 {worst_dip:.2f}dB > {thr['dip_db']}dB")
    cand.reasons = reasons
    cand.eligible = not reasons
    return cand


# ---------------------------------------------------------------- 搜索

def _parse_window(center: int, half: int, lo: int, hi: int) -> range:
    return range(max(lo, center - half), min(hi, center + half) + 1)


def _duration_valid(head: int, tail: int, fr: int, target_sec: float, tol_sec: float) -> bool:
    d = (tail - head) / fr
    return abs(d - target_sec) <= tol_sec + 1e-12


def search_candidates(
    src: WavData,
    head_center: int,
    tail_center: int,
    head_half: int,
    tail_half: int,
    target_sec: float,
    tol_sec: float,
    overlap_min: int,
    overlap_max: int,
    overlap_step: int,
    pos_step: int,
    curve: str,
    thr: dict,
    max_candidates: int,
    allow_silent: bool,
) -> tuple[list[Candidate], list[dict]]:
    """两阶段搜索。返回 (可选+接近候选列表, 无解时的接近项说明)。

    阶段一:枚举窗口内满足时长的 (head, tail),用端点跳变+短重叠失配做廉价打分;
    阶段二:对最优位置对枚举重叠长度并做完整实际处理与指标计算。
    各声道始终使用同一对 (head, tail)。
    """

    fr = src.framerate
    n = src.nframes
    head_positions = list(_parse_window(head_center, head_half, 0, n - 1))
    tail_positions = list(_parse_window(tail_center, tail_half, 1, n))
    # 步长不得超过窗口本身,避免小窗口被切片掏空
    heads = head_positions[::max(1, min(pos_step, len(head_positions)))]
    tails = tail_positions[::max(1, min(pos_step, len(tail_positions)))]

    probe0 = max(1, min(overlap_min, fr // 25))  # 40ms 量级探针
    stage1: list[tuple[float, int, int, bool]] = []
    duration_misses: list[dict] = []
    valid_pairs = 0
    # 重叠向 tail 之后延伸,最大重叠不能超出文件尾
    overlap_max = min(overlap_max, n - max(tails))
    for h in heads:
        for t in tails:
            if t <= h:
                continue
            if _duration_valid(h, t, fr, target_sec, tol_sec):
                valid_pairs += 1
                pair_probe = min(probe0, n - t)
                if pair_probe < 1:
                    continue
                cheap = _cheap_score(src, h, t, pair_probe)
                stage1.append((cheap, h, t, True))
            else:
                duration_misses.append({
                    "head": h, "tail": t,
                    "duration_sec": (t - h) / fr,
                    "duration_err_sec": (t - h) / fr - target_sec,
                })

    near_miss_duration: list[dict] = []
    if valid_pairs == 0:
        # 无解目标时长:给最接近的位置对与各自偏差
        duration_misses.sort(key=lambda d: abs(d["duration_err_sec"]))
        for d in duration_misses[:5]:
            d["reasons"] = [f"duration: 实际时长 {d['duration_sec']:.4f}s 超出目标 "
                            f"{target_sec:.4f}s ± {tol_sec:.4f}s(偏差 {d['duration_err_sec']:+.4f}s)"]
        return [], duration_misses[:5]

    if not stage1 or overlap_max < 1:
        # 时长能满足,但尾部窗口顶到文件尾,没有空间做哪怕 1 帧重叠
        for _, h, t, _ in stage1[:5]:
            near_miss_duration.append({
                "head": h, "tail": t,
                "duration_sec": (t - h) / fr,
                "duration_err_sec": (t - h) / fr - target_sec,
                "reasons": ["overlap: 尾部窗口已到文件尾,没有可用重叠空间,请把尾窗口前移"],
            })
        if not near_miss_duration:
            near_miss_duration.append({
                "head": heads[0], "tail": tails[-1],
                "duration_sec": (tails[-1] - heads[0]) / fr,
                "duration_err_sec": (tails[-1] - heads[0]) / fr - target_sec,
                "reasons": ["overlap: 尾部窗口已到文件尾,没有可用重叠空间,请把尾窗口前移"],
            })
        return [], near_miss_duration

    stage1.sort(key=lambda z: (z[0], z[1], z[2]))
    kept = stage1[: max(400, max_candidates * 8)]

    stage2_cheap: list[tuple[float, int, int, int]] = []
    omax = min(overlap_max, max(1, (min(t - h for _, h, t, _ in kept)) // 2))
    if omax < overlap_min:
        # 用户要求的最小重叠在当前窗口内放不下
        return [], [{
            "head": h, "tail": t,
            "duration_sec": (t - h) / fr,
            "duration_err_sec": (t - h) / fr - target_sec,
            "reasons": [f"overlap: 最小重叠 {overlap_min} 帧超过可用空间 {omax} 帧,"
                        f"请前移尾窗口或减小 --overlap-min"],
        } for _, h, t, _ in kept[:5]]
    overlaps = list(range(overlap_min, omax + 1, max(1, overlap_step)))
    if omax not in overlaps:
        overlaps.append(omax)
    for _, h, t, _ in kept:
        pair_omax = min(omax, n - t)  # 重叠区 [t, t+O) 不能超出文件尾
        for O in overlaps:
            if O >= (t - h) or O > pair_omax:
                continue
            cheap = _cheap_score(src, h, t, O)
            stage2_cheap.append((cheap, h, t, O))
    if not stage2_cheap:
        return [], [{
            "head": h, "tail": t,
            "duration_sec": (t - h) / fr,
            "duration_err_sec": (t - h) / fr - target_sec,
            "reasons": ["overlap: 没有落在合法范围内的重叠长度,请收窄尾窗口或减小重叠下限"],
        } for _, h, t, _ in kept[:5]]
    stage2_cheap.sort(key=lambda z: (z[0], z[1], z[2], z[3]))

    full: list[Candidate] = []
    seen: set[tuple[int, int, int]] = set()
    for _, h, t, O in stage2_cheap[: max(60, max_candidates * 2)]:
        key = (h, t, O)
        if key in seen:
            continue
        seen.add(key)
        cand = score_processed(src, h, t, O, curve)
        evaluate_eligibility(cand, thr)
        full.append(cand)

    full.sort(key=lambda c: (not c.eligible, c.cost, c.head, c.tail, c.overlap))
    eligible = [c for c in full if c.eligible and (allow_silent or not c.silent)]
    others = [c for c in full if not (c.eligible and (allow_silent or not c.silent))]
    picked = (eligible + others)[:max_candidates]
    for i, c in enumerate(picked):
        c.id = f"c{i + 1:04d}"
    return picked, near_miss_duration


def _cheap_score(src: WavData, h: int, t: int, O: int) -> float:
    """阶段一/二的廉价打分:各声道端点跳变 + 重叠失配,取声道最大值。"""

    O = max(1, min(O, t - h - 1, src.nframes - t))
    scores = []
    for ch in range(src.nchannels):
        s = src.channels[ch]
        jump = abs(s[t - 1] - s[h])
        # 头材料取圈头源段 [h, h+O),尾后材料 [t, t+O),同位置对齐比较
        h_seg = s[h: h + O]
        t_seg = s[t: t + O]
        mismatch = rms([a - b for a, b in zip(h_seg, t_seg)])
        scores.append(jump + mismatch)
    return max(scores)


def verify_junction(loop_chs: list[list[float]], src: WavData, head: int, tail: int) -> None:
    """断言成品圈头与源一致,且三圈拼放的每个接点取到同一对边界样本。"""

    L = tail - head
    for ch, loop in enumerate(loop_chs):
        if len(loop) != L:
            raise AssertionError(f"声道 {ch}: 成品长度 {len(loop)} != {L}")
        if loop[0] != src.channels[ch][head]:
            raise AssertionError(f"声道 {ch}: 成品圈头与源采样不一致")
    # 三圈拼放:每个接缝两侧必须恰好是 (上一圈尾样本, 下一圈头样本)
    for ch, loop in enumerate(loop_chs):
        concat = loop + loop + loop
        for rep in (1, 2):
            if concat[rep * L - 1] != loop[L - 1] or concat[rep * L] != loop[0]:
                raise AssertionError(f"声道 {ch}: 第 {rep} 个拼放接点与循环边界不一致")
