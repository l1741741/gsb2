# -*- coding: utf-8 -*-
"""锚点驱动的保音高时间拉伸（相位声码器，纯标准库实现）。

时间映射
--------
用户给出 (源采样点 s_i, 目标采样点 d_i) 锚点序列，要求：
  * 严格递增；首点为 (0, 0)；源末点 == 输入样本数；目标末点 == 输出样本数
    （最后一点表示素材末端，不是多一个样本）；
  * 锚点之间按分段线性映射，每段倍率 r = (d_{i+1}-d_i)/(s_{i+1}-s_i)，
    相邻段可以一快一慢。
输出总采样数严格等于最后一个目标锚点。

算法
----
恒定合成跳点 Hs 的 STFT 相位声码器，配 identity phase locking：
  * 合成帧位置 u = m*Hs 恒定，分析帧位置 a(u) 由分段线性映射反解；
  * 每个 FFT bin 用相邻分析帧的相位差（减去 bin 中心频率在"实际分析跳点"
    上的相位推进，再 wrap 到 ±pi）估计瞬时频率；
  * 用该瞬时频率在合成跳点上推进合成相位，合成谱保持原谱幅度
    （identity phase locking），逆变换后 Hann² 重叠相加。
因此任意（含非整数周期的）跳点下稳定音调的瞬时频率严格保持，段边界处
相位连续，不会出现 OLA/WSOLA 在纯音上的反相抵消。
立体声在每一路独立做相位传播，但使用完全相同的分析/合成位置表，
两路相对定时原样保留。
"""

import argparse
import cmath
import json
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from wavfile import read_wav, write_wav  # noqa: E402

# FFT 长度必须是 2 的幂（radix-2）。1024 点在 44.1k/48k 下约 21~23ms，
# 合成跳点 256 给出 75% 重叠，满足 Hann 窗 COLA 条件。
FRAME_LEN = 1024
SYN_HOP = 256
MAX_TEMPO = 4.0
MIN_TEMPO = 0.25
_TWO_PI = 2.0 * math.pi


class AnchorError(ValueError):
    pass


def validate_anchors(anchors, src_frames, out_frames=None):
    """校验并归一化锚点。anchors 为 [(src, dst), ...]，返回同结构的 list。"""
    if not isinstance(anchors, (list, tuple)) or len(anchors) < 2:
        raise AnchorError("至少需要两个锚点（首末端）")
    norm = []
    for idx, pair in enumerate(anchors):
        if len(pair) != 2:
            raise AnchorError("第 %d 个锚点不是 (源, 目标) 二元组" % idx)
        s, d = pair
        if not isinstance(s, int) or not isinstance(d, int):
            raise AnchorError("锚点必须是整数采样点: %r" % (pair,))
        norm.append((s, d))

    prev_s, prev_d = -1, -1
    for s, d in norm:
        if s <= prev_s or d <= prev_d:
            raise AnchorError("锚点必须严格递增: 源/目标在 %r 处未前进" % ((s, d),))
        if s < 0 or d < 0:
            raise AnchorError("锚点不能为负: %r" % ((s, d),))
        prev_s, prev_d = s, d

    if norm[0] != (0, 0):
        raise AnchorError("首个锚点必须是 (0, 0)，实际为 %r" % (norm[0],))
    if norm[-1][0] != src_frames:
        raise AnchorError(
            "最后一个源锚点必须等于输入样本数 %d，实际为 %d（末点表示素材末端）"
            % (src_frames, norm[-1][0])
        )
    if out_frames is not None and norm[-1][1] != out_frames:
        raise AnchorError("最后一个目标锚点必须等于输出样本数 %d" % out_frames)

    for i in range(len(norm) - 1):
        seg_src = norm[i + 1][0] - norm[i][0]
        seg_dst = norm[i + 1][1] - norm[i][1]
        tempo = seg_dst / seg_src
        if tempo > MAX_TEMPO or tempo < MIN_TEMPO:
            # 不拦截，只提示：极端倍率下相位声码器的瞬态弥散会变明显
            print(
                "警告: 段 %d 倍率 %.3f 超出建议区间 [%.2f, %.2f]"
                % (i, tempo, MIN_TEMPO, MAX_TEMPO),
                file=sys.stderr,
            )
    return norm


def _make_inverse_map(anchors):
    """返回 map_dst_to_src(d)：目标采样点 -> 源侧标称位置（浮点）。"""
    src = [a[0] for a in anchors]
    dst = [a[1] for a in anchors]

    def f(d):
        if d <= 0:
            return float(src[0])
        if d >= dst[-1]:
            return float(src[-1])
        lo, hi = 0, len(dst) - 1
        while hi - lo > 1:
            mid = (lo + hi) // 2
            if dst[mid] <= d:
                lo = mid
            else:
                hi = mid
        d0, d1 = dst[lo], dst[hi]
        s0, s1 = src[lo], src[hi]
        return s0 + (s1 - s0) * (d - d0) / (d1 - d0)

    return f


# --------------------------------------------------------------------------
# radix-2 迭代 FFT（输入长度须为 2 的幂），比逐点 DFT 快约 N/log2(N) 倍
# --------------------------------------------------------------------------

def fft(x):
    n = len(x)
    if n & (n - 1):
        raise ValueError("FFT 长度必须是 2 的幂，收到 %d" % n)
    # 位反转置换
    a = list(x)
    j = 0
    for i in range(1, n):
        bit = n >> 1
        while j & bit:
            j ^= bit
            bit >>= 1
        j ^= bit
        if i < j:
            a[i], a[j] = a[j], a[i]
    # 预计算各级旋转因子
    length = 2
    while length <= n:
        half = length >> 1
        wlen = cmath.exp(-2j * math.pi / length)
        twiddles = [1.0 + 0.0j]
        for _ in range(1, half):
            twiddles.append(twiddles[-1] * wlen)
        for start in range(0, n, length):
            for k in range(half):
                u = a[start + k]
                v = a[start + k + half] * twiddles[k]
                a[start + k] = u + v
                a[start + k + half] = u - v
        length <<= 1
    return a


def ifft(a):
    n = len(a)
    conj = [v.conjugate() for v in a]
    spec = fft(conj)
    return [v.conjugate() / n for v in spec]


def time_stretch(channels, anchors, frame_len=FRAME_LEN, syn_hop=SYN_HOP,
                 delta_max=None):
    """对多声道信号做锚点驱动的保音高拉伸（相位声码器）。

    channels: list[list[float]]；anchors: [(src, dst), ...]（已校验）。
    delta_max 仅为兼容旧调用签名保留，相位声码器不使用平移搜索。

    多声道处理：在左右混合信号上做一次相位传播得到全声道共用的合成相位，
    各声道保留自己的幅度谱。因此两路使用完全相同的分析/合成位置表，
    同一声像事件落在完全相同的输出样本上，相对定时逐样本保留
    （相位声码器的窗口精度为一个 FFT 窗，亚窗口级的声道间微延时会被
    窗口积分平滑，这是 STFT 类算法的固有边界）。
    返回 (out_channels, schedule)；schedule 记录每个合成帧实际采用的
    分析/合成位置，供报告核对。
    """
    nch = len(channels)
    src_frames = len(channels[0])
    out_frames = anchors[-1][1]
    n = frame_len
    hs = syn_hop
    if n & (n - 1):
        raise ValueError("frame_len 必须是 2 的幂（radix-2 FFT），收到 %d" % n)
    nbins = n // 2 + 1

    inv_map = _make_inverse_map(anchors)
    window = [0.5 - 0.5 * math.cos(_TWO_PI * k / (n - 1)) for k in range(n)]
    # 各 bin 中心角频率
    bin_w = [_TWO_PI * k / n for k in range(nbins)]

    if nch == 1:
        mix = channels[0]
    else:
        mix = [sum(ch[i] for ch in channels) / nch for i in range(src_frames)]

    out = [[0.0] * out_frames for _ in range(nch)]
    wsum = [0.0] * out_frames
    schedule = []

    # 混合信号上的单一相位传播状态，全声道共用
    prev_ana_phase = None
    prev_syn_phase = None
    prev_ana_pos = 0

    m = 0
    while True:
        u = m * hs
        if u >= out_frames:
            break
        ana_pos_f = inv_map(u)
        a = int(round(ana_pos_f))
        a_clamped = max(0, min(a, src_frames - n))
        v0, v1 = u, min(u + n, out_frames)
        syn_hop_real = u - (m - 1) * hs if m > 0 else hs

        # 混合分析帧 -> 全声道共用的合成相位
        mix_frame = [
            (mix[a_clamped + k] if 0 <= a_clamped + k < src_frames else 0.0)
            * window[k]
            for k in range(n)
        ]
        mix_spec = fft(mix_frame)
        ana_phase = [math.atan2(mix_spec[k].imag, mix_spec[k].real)
                     for k in range(nbins)]

        if prev_ana_phase is None:
            syn_phase = ana_phase[:]
        else:
            ana_hop = max(1, a_clamped - prev_ana_pos)
            syn_phase = [0.0] * nbins
            for k in range(nbins):
                dphi = ana_phase[k] - prev_ana_phase[k] - bin_w[k] * ana_hop
                dphi -= _TWO_PI * round(dphi / _TWO_PI)
                inst_w = bin_w[k] + dphi / ana_hop
                syn_phase[k] = prev_syn_phase[k] + inst_w * syn_hop_real

        # 每个声道用自己的幅度谱 + 共用合成相位重建
        for c in range(nch):
            src = channels[c]
            ch_frame = [
                (src[a_clamped + k] if 0 <= a_clamped + k < src_frames else 0.0)
                * window[k]
                for k in range(n)
            ]
            ch_spec = fft(ch_frame)
            mag = [abs(ch_spec[k]) for k in range(nbins)]
            full = [
                mag[k] * cmath.exp(1j * syn_phase[k]) for k in range(nbins)
            ]
            full += [full[n - k].conjugate() for k in range(nbins, n)]
            z = ifft(full)

            for k in range(v1 - v0):
                w = window[k]
                wsum[v0 + k] += w * w
                out[c][v0 + k] += w * z[k].real

        prev_ana_phase = ana_phase
        prev_syn_phase = syn_phase
        prev_ana_pos = a_clamped

        schedule.append({
            "frame": m,
            "dst_start": v0,
            "dst_end": v1,
            "nominal_src": round(ana_pos_f, 3),
            "accepted_src": a_clamped,
            "syn_hop": syn_hop_real,
        })
        m += 1

    # Hann² 归一化；末端理论边界权重不足处回退原值（避免除零）
    for v in range(out_frames):
        if wsum[v] > 1e-9:
            inv_w = 1.0 / wsum[v]
            for c in range(nch):
                out[c][v] *= inv_w
    return out, schedule


def build_segment_report(anchors):
    segs = []
    for i in range(len(anchors) - 1):
        s0, d0 = anchors[i]
        s1, d1 = anchors[i + 1]
        segs.append({
            "index": i,
            "src_start": s0,
            "src_end": s1,
            "dst_start": d0,
            "dst_end": d1,
            "src_samples": s1 - s0,
            "dst_samples": d1 - d0,
            "tempo": round((d1 - d0) / (s1 - s0), 6),
        })
    return segs


def parse_anchor_text(text):
    """解析 's0:d0,s1:d1,...' 形式的锚点字符串。"""
    anchors = []
    for tok in text.split(","):
        tok = tok.strip()
        if not tok:
            continue
        parts = tok.split(":")
        if len(parts) != 2:
            raise AnchorError("锚点格式应为 源:目标，收到 %r" % tok)
        try:
            anchors.append((int(parts[0]), int(parts[1])))
        except ValueError:
            raise AnchorError("锚点必须是整数: %r" % tok)
    return anchors


def main(argv=None):
    p = argparse.ArgumentParser(
        description="锚点驱动的保音高 WAV 时间拉伸（相位声码器，纯标准库）",
    )
    p.add_argument("input", help="输入 PCM WAV（单声道或立体声）")
    p.add_argument("output", help="输出 WAV（采样率/位深/声道数与输入一致）")
    p.add_argument(
        "--map",
        help="锚点字符串，形如 '0:0,4800:3600,9600:9600'（源:目标 采样点）",
    )
    p.add_argument(
        "--anchors-file",
        help="JSON 锚点文件，内容为 [[src,dst], ...] 或 {'anchors': [...]}",
    )
    p.add_argument("--report", help="可选：把完整报告写成 JSON")
    p.add_argument("--frame-len", type=int, default=FRAME_LEN)
    p.add_argument("--syn-hop", type=int,default=SYN_HOP)
    args = p.parse_args(argv)

    if not args.map and not args.anchors_file:
        p.error("必须提供 --map 或 --anchors-file")

    if args.anchors_file:
        with open(args.anchors_file, "r", encoding="utf-8") as f:
            payload = json.load(f)
        raw = payload["anchors"] if isinstance(payload, dict) else payload
        anchors = [(int(s), int(d)) for s, d in raw]
    else:
        anchors = parse_anchor_text(args.map)

    wav = read_wav(args.input)
    anchors = validate_anchors(anchors, wav["frames"])

    out, schedule = time_stretch(
        wav["data"], anchors,
        frame_len=args.frame_len, syn_hop=args.syn_hop,
    )
    assert len(out[0]) == anchors[-1][1]
    write_wav(args.output, wav["sample_rate"], wav["channels"],
              wav["sample_width"], out)

    report = {
        "input": os.path.abspath(args.input),
        "output": os.path.abspath(args.output),
        "algorithm": "phase vocoder + identity phase locking",
        "sample_rate": wav["sample_rate"],
        "channels": wav["channels"],
        "sample_width_bytes": wav["sample_width"],
        "input_frames": wav["frames"],
        "output_frames": len(out[0]),
        "frame_len": args.frame_len,
        "syn_hop": args.syn_hop,
        "anchors": [{"src": s, "dst": d} for s, d in anchors],
        "segments": build_segment_report(anchors),
        "frames": schedule,
    }
    text = json.dumps(report, ensure_ascii=False, indent=2)
    if args.report:
        with open(args.report, "w", encoding="utf-8") as f:
            f.write(text + "\n")
    print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
