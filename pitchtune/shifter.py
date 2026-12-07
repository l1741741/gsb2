"""保持时长的帧级变调（OLA/WSOLA 风格）。

记号约定（与 correction 模块一致）：
    shift_cents > 0 表示把音高向上拉；
    比率 r = 2**(shift_cents/1200)，r>1 时输入波形在时间上被压缩，
    同样的周期占用更少采样 -> 音高升高。

实现要点：
- 合成帧以固定 hop 排列在输出网格上，Hann 窗 4 倍重叠满足 COLA，
  输出长度与输入严格一致；
- 分析指针 ana_pos 与合成指针同步起步，按 r 累积推进，
  r=1 时分析帧与合成帧位置完全重合，恒等路径逐点还原原信号；
- 本工具的修正量小（通常 ±50 cents 内）且比率平滑，默认关闭 WSOLA
  搜索（max_search_hops=0）——搜索窗过大反而会整周期抵消累积时移；
  需要时可显式开启，同步参考取理想时间网格而非上一实际帧；
- 分析帧重采样到“合成帧应有的时长”：r>1 时取更长的输入片段压回 win，
  周期被压缩 = 升调；不做补零，避免叠加能量失真；
- 每帧与同位置原信号按局部权重 w 交叉淡化：w=0 时输出就是原帧，
  无声/无可靠音高帧、起始滑入起点、段边缘均不参与修正；
- 标注区间外不进入本模块，由 apply_correction 直接复制原样本。
"""

from __future__ import annotations

import numpy as np

try:  # scipy 仅用于更高质量的插值，缺失时回退到 numpy 线性插值
    from scipy.interpolate import PchipInterpolator as _Pchip

    def _resample(frame: np.ndarray, n_out: int) -> np.ndarray:
        n_out = max(2, n_out)
        if n_out == frame.size:
            return frame.copy()
        x_src = np.linspace(0.0, frame.size - 1.0, n_out)
        return _Pchip(np.arange(frame.size), frame)(x_src)

except Exception:  # pragma: no cover - 无 scipy 环境走此分支

    def _resample(frame: np.ndarray, n_out: int) -> np.ndarray:
        n_out = max(2, n_out)
        if n_out == frame.size:
            return frame.copy()
        x_src = np.linspace(0.0, frame.size - 1.0, n_out)
        i0 = np.floor(x_src).astype(np.int64)
        i1 = np.minimum(i0 + 1, frame.size - 1)
        frac = x_src - i0
        return frame[i0] * (1.0 - frac) + frame[i1] * frac


def _best_sync_offset(
    seg: np.ndarray,
    pos: int,
    ref_pos: int,
    win: int,
    max_search: int,
) -> int:
    """在 pos±max_search 内找与 ref_pos 处波形延续性最好的偏移。

    WSOLA 要点：参考位置是“理想时间网格”上与当前合成点自然相邻的位置
    （即上一合成帧对应的理想分析位置），不是上一帧实际选中的位置，
    否则同步会周期性地把压缩/拉伸量整周期抵消掉。
    """
    if ref_pos < 0 or max_search <= 0:
        return 0
    lo = max(-max_search, -pos)
    hi = min(max_search, seg.size - pos - win)
    if hi <= lo or ref_pos + win > seg.size:
        return 0
    ref = seg[ref_pos:ref_pos + win]
    ref_energy = float(np.dot(ref, ref)) + 1e-12
    best_off, best_score = 0, -np.inf
    for off in range(lo, hi + 1):
        cur = seg[pos + off:pos + off + win]
        score = float(np.dot(cur, ref)) / (
            np.sqrt(float(np.dot(cur, cur)) * ref_energy) + 1e-12
        )
        if score > best_score:
            best_score, best_off = score, off
    return best_off


def shift_segment(
    samples: np.ndarray,
    start: int,
    end: int,
    ratio: np.ndarray,
    weight: np.ndarray,
    hop: int = 240,
    overlap: int = 4,
    max_search_hops: int = 0,
) -> np.ndarray:
    """对 [start, end) 变调，返回与该段等长的 float 数组。

    ratio/weight 为全文件长度数组；权重为 0 处输出退化为原信号。
    """
    seg_len = end - start
    # 该段比率恒等（如 strength=0）：任何重采样都不需要，逐点返回原信号
    if np.all(np.abs(ratio[start:end] - 1.0) < 1e-12):
        return samples[start:end].astype(np.float64).copy()
    win = hop * overlap
    # 归一化 Hann：按 hop 网格叠加时内部窗和恒为 1（np.hanning 端点为 0，
    # 其理论 COLA 常数为 overlap/2，这里用实测常数校准而非硬编码）
    raw_window = np.hanning(win).astype(np.float64)
    probe = np.zeros(win * 3)
    for k in range(overlap + 2):
        s = k * hop
        if s + win <= probe.size:
            probe[s:s + win] += raw_window
    cola_const = float(np.median(probe[win:2 * win]))
    window = raw_window / cola_const
    max_search = max_search_hops * hop

    # 前后各垫 win 个采样：分析帧在段首/段尾都能取满完整窗，
    # 恒等路径下分析位置 = origin + syn 永远有效，无需钳制
    left_pad = min(win, start)
    right_pad = min(win, samples.size - end)
    parts = []
    if left_pad:
        parts.append(samples[start - left_pad:start])
    parts.append(samples[start:end])
    if right_pad:
        parts.append(samples[end:end + right_pad])
    seg = np.concatenate(parts)
    origin = left_pad  # seg 内与段起点对齐的下标

    # 合成网格只铺段内；COLA 在段内部精确成立，
    # 段首/段尾各缺最多一个窗的覆盖，最后与原信号交叉淡化补齐
    out = np.zeros(seg_len, dtype=np.float64)
    n_frames = int(np.ceil(seg_len / hop))
    ana_pos = float(origin)      # 实际分析指针（seg 坐标）
    ideal_pos = float(origin)    # 理想网格指针（WSOLA 同步参考）

    for k in range(n_frames):
        syn = k * hop             # 合成位置（段坐标）
        if syn >= seg_len:
            break
        file_center = start + syn
        r = float(ratio[min(file_center, ratio.size - 1)])
        w = float(weight[min(file_center, weight.size - 1)])

        if abs(r - 1.0) < 1e-6:
            # 恒等路径：分析帧严格位于合成位置（垫板保证不越界），
            # 不做 WSOLA 搬移，否则周期性信号的互相关会把帧锁到周期偏移上
            ana = origin + syn
        else:
            base = int(round(ana_pos))
            # 参考点 = 理想网格上与当前点相隔一个合成 hop 的位置
            ref = int(round(ideal_pos))
            off = _best_sync_offset(seg, base, ref, win, max_search)
            ana = min(max(base + off, 0), seg.size - win)
        frame = seg[ana:ana + win]
        if frame.size < win:  # 垫板已尽力，末尾仍不足时零填充对齐
            frame = np.pad(frame, (0, win - frame.size))

        if abs(r - 1.0) < 1e-6 or w <= 1e-12:
            # 恒等 / 不参与修正：直接使用原位置的帧
            processed = frame
        else:
            # 取长度 win*r 的输入片段重采样回 win：
            # r>1 -> 更长内容压进同样窗长 -> 周期变短 -> 升调
            src_len = int(round(win * r))
            src_start = ana
            available = seg.size - src_start
            if src_len <= available:
                src = seg[src_start:src_start + src_len]
            else:
                src = np.pad(seg[src_start:], (0, src_len - available))
            processed = _resample(src, win)

        blended = window * (w * processed + (1.0 - w) * frame)
        hi = min(seg_len, syn + win)
        out[syn:hi] += blended[:hi - syn]

        # 实际分析指针按局部比率推进（累积积分，支持时变比率）；
        # 理想指针按单位速率推进，作为下一帧 WSOLA 对齐参考
        ana_pos += hop * r
        ideal_pos += hop

    # COLA 窗和在段内为 1，段首/段尾不足一个窗处小于 1；
    # 不足部分直接用原信号按 (1 - 窗和) 补回，保证恒等路径精确还原
    cola = np.zeros(seg_len)
    for k in range(n_frames):
        syn = k * hop
        if syn >= seg_len:
            break
        hi = min(seg_len, syn + win)
        cola[syn:hi] += window[:hi - syn]
    cola = np.minimum(cola, 1.0)
    original = samples[start:end]
    out = out + original * (1.0 - cola)
    return out


def apply_correction(
    samples: np.ndarray,
    active: np.ndarray,
    ratio: np.ndarray,
    weight: np.ndarray,
    hop: int = 240,
    crossfade_ms: float = 8.0,
    sample_rate: int = 48000,
) -> np.ndarray:
    """整文件处理：标注段变调，区间外原样，接缝交叉淡化。"""
    out = samples.astype(np.float64).copy()
    if not np.any(active):
        return out

    edges = np.diff(active.astype(np.int8))
    starts = list(np.where(edges == 1)[0] + 1)
    ends = list(np.where(edges == -1)[0] + 1)
    if active[0]:
        starts = [0] + starts
    if active[-1]:
        ends = ends + [active.size]

    fade = int(round(sample_rate * crossfade_ms / 1000.0))
    for s, e in zip(starts, ends):
        # 恒等段（如 strength=0）：原样本已经在 out 里，直接跳过
        if np.all(np.abs(ratio[s:e] - 1.0) < 1e-12):
            continue
        shifted = shift_segment(samples, s, e, ratio, weight, hop=hop)
        region = out[s:e].copy()
        f = min(fade, (e - s) // 4)
        if f > 1:
            ramp_in = np.linspace(0.0, 1.0, f)
            ramp_out = np.linspace(1.0, 0.0, f)
            blended = shifted.copy()
            blended[:f] = ramp_in * shifted[:f] + (1.0 - ramp_in) * region[:f]
            blended[-f:] = ramp_out * shifted[-f:] + (1.0 - ramp_out) * region[-f:]
        else:
            blended = shifted
        out[s:e] = blended
    return out
