"""音频特征：STFT 幅度、对数频带包络、频谱通量、样本级起音曲线与峰值挑选。

所有时间坐标最终都换算回源文件的绝对采样号；帧只是内部分析网格。
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np

# 分析窗长 / 帧移（样本）。1024 点 @44.1k ≈ 23.2ms，@48k ≈ 21.3ms。
DEFAULT_N_FFT = 1024
DEFAULT_HOP = 256
DEFAULT_N_BANDS = 24
BAND_FMIN = 80.0
BAND_FMAX = 14000.0
FLUX_FMAX_HZ = 12000.0


@dataclass
class Features:
    sr: int
    n_fft: int
    hop: int
    mag: np.ndarray          # (n_frames, n_fft//2+1) float32 幅度谱
    band: np.ndarray        # (n_frames, n_bands) float64 频带能量和
    band_log: np.ndarray    # 对数压缩后的频带能量和（旧补丁表示）
    env: np.ndarray         # (n_frames, n_bands) 频带内逐 bin 平均的对数谱包络
    flux: np.ndarray        # (n_frames,) 宽带频谱通量（新起音线索 A）
    flux_hf: np.ndarray     # (n_frames,) 1.5k–12k 高频通量（分离尾音上的新攻击）
    attack: np.ndarray      # (n_samples,) 样本级 RMS 上升曲线（起音精确定位）
    band_edges: np.ndarray
    band_bins: list[np.ndarray]


def band_bin_groups(sr: int, n_fft: int, n_bands: int = DEFAULT_N_BANDS,
                    fmin: float = BAND_FMIN, fmax: float = BAND_FMAX):
    """对数等比分频带，返回 (edges_hz, 每个频带对应的 FFT bin 索引)。"""
    fmax = min(fmax, sr / 2.0 * 0.98)
    edges = np.geomspace(fmin, fmax, n_bands + 1)
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / sr)
    groups = []
    for i in range(n_bands):
        if i == n_bands - 1:
            sel = np.where((freqs >= edges[i]) & (freqs <= edges[i + 1]))[0]
        else:
            sel = np.where((freqs >= edges[i]) & (freqs < edges[i + 1]))[0]
        if sel.size == 0:  # 极端采样率下兜底
            sel = np.array([min(n_fft // 2, max(1, int(edges[i] * n_fft / sr)))])
        groups.append(sel)
    return edges, groups


def stft_mag(x: np.ndarray, n_fft: int = DEFAULT_N_FFT, hop: int = DEFAULT_HOP,
             chunk_frames: int = 4096) -> np.ndarray:
    """分块 STFT 幅度谱，帧 f 的窗起点为 f*hop（左对齐）。"""
    x = np.asarray(x, dtype=np.float64)
    n = x.shape[0]
    if n < n_fft:
        # 极短参考：右侧补零到一个窗长
        x = np.pad(x, (0, n_fft - n))
        n = x.shape[0]
    n_frames = 1 + (n - n_fft) // hop
    starts = np.arange(n_frames, dtype=np.int64) * hop
    window = np.hanning(n_fft).astype(np.float64)
    parts = []
    for s in range(0, n_frames, chunk_frames):
        st = starts[s:s + chunk_frames]
        idx = st[:, None] + np.arange(n_fft)[None, :]
        frames = x[idx] * window[None, :]
        spec = np.fft.rfft(frames, n=n_fft, axis=1)
        parts.append(np.abs(spec).astype(np.float32))
    return np.concatenate(parts, axis=0)


def band_envelope(mag: np.ndarray, band_bins: list[np.ndarray]) -> np.ndarray:
    """把幅度谱按频带求和，得到 (n_frames, n_bands) 能量包络。"""
    cols = [mag[:, idx].sum(axis=1) for idx in band_bins]
    return np.stack(cols, axis=1).astype(np.float64)


def log_compress(band: np.ndarray, gain: float = 3.0) -> np.ndarray:
    """对数压缩，压低强频带的动态范围，让音色形状而非电平主导相似度。"""
    return np.log1p(gain * np.maximum(band, 0.0))


def band_log_envelope(mag: np.ndarray, band_bins: list[np.ndarray],
                      log_gain: float = 6.0) -> np.ndarray:
    """宽度归一化的对数谱包络。

    每个对数频带内对 FFT bin 的对数幅度取平均（而不是求和），
    避免高频带因包含更多 bin 而在相似度中占绝对主导；军鼓的低中频
    腔体峰与镲的纯高频分布因此都能被模板区分。
    """
    log_mag = np.log1p(log_gain * mag.astype(np.float64))
    return np.stack([log_mag[:, idx].mean(axis=1) for idx in band_bins], axis=1)


def spectral_flux(mag: np.ndarray, sr: int, n_fft: int,
                  fmax_hz: float = FLUX_FMAX_HZ,
                  fmin_hz: float = 0.0) -> np.ndarray:
    """正差分频谱通量：只奖励新出现的能量（起音），不奖励持续尾音。

    fmin_hz>0 时只累计该频率以上的 bin（高频瞬态通道），
    用于在低频腔体尾音之上分辨相隔很近的新击打。
    """
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / sr)
    kmax = int(np.searchsorted(freqs, fmax_hz, side="right"))
    kmin = int(np.searchsorted(freqs, fmin_hz, side="left"))
    kmin = min(kmin, kmax - 1)
    log_mag = np.log1p(6.0 * mag[:, kmin:kmax].astype(np.float64))
    flux = np.zeros(mag.shape[0], dtype=np.float64)
    if mag.shape[0] >= 2:
        pos_diff = np.maximum(0.0, np.diff(log_mag, axis=0))
        flux[1:] = pos_diff.sum(axis=1)
    return flux


def attack_curve(x: np.ndarray, sr: int) -> np.ndarray:
    """样本级起音曲线：短时 RMS 在约 3ms 跨度上的正向上升量。

    尾音是缓慢衰减，差分接近 0；新击打的攻击沿会形成尖锐峰值，
    因此同一尾音上的第二次击打仍能产生独立峰值。
    """
    x = np.asarray(x, dtype=np.float64)
    smooth_w = max(16, int(round(0.002 * sr)))   # 2 ms RMS 平滑窗
    rise_d = max(8, int(round(0.003 * sr)))      # 3 ms 上升差分跨度
    kernel = np.ones(smooth_w, dtype=np.float64) / smooth_w
    rms = np.sqrt(np.convolve(x * x, kernel, mode="same") + 1e-12)
    atk = np.zeros_like(rms)
    if rms.shape[0] > rise_d:
        atk[rise_d:] = np.maximum(0.0, rms[rise_d:] - rms[:-rise_d])
    return atk


def compute_features(audio_float: np.ndarray, sr: int,
                     n_fft: int = DEFAULT_N_FFT, hop: int = DEFAULT_HOP,
                     n_bands: int = DEFAULT_N_BANDS) -> Features:
    mag = stft_mag(audio_float, n_fft=n_fft, hop=hop)
    edges, groups = band_bin_groups(sr, n_fft, n_bands)
    band = band_envelope(mag, groups)
    band_log = log_compress(band)
    env = band_log_envelope(mag, groups)
    flux = spectral_flux(mag, sr, n_fft)
    flux_hf = spectral_flux(mag, sr, n_fft, fmin_hz=1500.0)
    attack = attack_curve(audio_float, sr)
    return Features(sr=sr, n_fft=n_fft, hop=hop, mag=mag, band=band,
                    band_log=band_log, env=env, flux=flux, flux_hf=flux_hf,
                    attack=attack, band_edges=edges, band_bins=groups)


def pick_peaks(values: np.ndarray, min_distance: int, floor: float = 0.0,
               ) -> np.ndarray:
    """贪心 NMS 峰值挑选：按幅值降序，间距小于 min_distance 的只留最强。

    返回按索引升序排列的峰值下标。
    """
    v = np.asarray(values, dtype=np.float64)
    if v.size == 0:
        return np.array([], dtype=np.int64)
    # 局部极大（含平台取左侧），且不低于 floor
    is_local = np.zeros(v.shape, dtype=bool)
    is_local[1:-1] = (v[1:-1] >= v[:-2]) & (v[1:-1] >= v[2:])
    candidates = np.flatnonzero(is_local & (v >= floor))
    if candidates.size == 0 and v.max() >= floor:
        candidates = np.array([int(np.argmax(v))])
    order = candidates[np.argsort(-v[candidates], kind="stable")]
    accepted: list[int] = []
    for idx in order:
        idx = int(idx)
        if all(abs(idx - a) >= min_distance for a in accepted):
            accepted.append(idx)
    accepted.sort()
    return np.asarray(accepted, dtype=np.int64)


def pick_onset_peaks(flux: np.ndarray, sr: int, hop: int,
                      min_gap_s: float = 0.03,
                      abs_ratio: float = 0.10,
                      prom_ratio: float = 0.06,
                      local_s: float = 0.12) -> np.ndarray:
    """起音通量峰值挑选：局部极大 + 绝对下限 + 相对局部均值的突出度。

    普通全局阈值会把衰减尾音上的随机通量小峰也当成起音；这里要求候选峰
    既高于全局鲁棒尺度的 abs_ratio，又比约 local_s 窗内的局部均值高出
    prom_ratio*scale，从而只保留真正的新攻击。返回按强度贪心 NMS 后的
    帧下标（升序）。
    """
    v = np.convolve(np.asarray(flux, dtype=np.float64),
                    np.ones(3) / 3.0, mode="same")
    if v.size == 0:
        return np.array([], dtype=np.int64)
    scale = float(np.percentile(v, 99)) + 1e-9
    w = max(3, int(round(local_s * sr / hop)))
    local_mean = np.convolve(v, np.ones(w) / w, mode="same")
    gap = max(1, int(round(min_gap_s * sr / hop)))
    cand = []
    for i in range(1, v.size - 1):
        if v[i] >= v[i - 1] and v[i] >= v[i + 1]:
            if (v[i] >= abs_ratio * scale
                    and v[i] >= local_mean[i] + prom_ratio * scale):
                cand.append(i)
    cand.sort(key=lambda i: -v[i])
    keep: list[int] = []
    for i in cand:
        if all(abs(i - j) >= gap for j in keep):
            keep.append(int(i))
    keep.sort()
    return np.asarray(keep, dtype=np.int64)


def frame_of_sample(sample: int, hop: int) -> int:
    return int(round(sample / hop))


def extract_patch(band_log: np.ndarray, start_frame: int, n_frames: int) -> np.ndarray:
    """从对数频带包络中取 n_frames 行；越界部分补零。"""
    n_total, n_bands = band_log.shape
    patch = np.zeros((n_frames, n_bands), dtype=np.float64)
    src0 = max(0, start_frame)
    src1 = min(n_total, start_frame + n_frames)
    if src1 > src0:
        dst0 = src0 - start_frame
        patch[dst0:dst0 + (src1 - src0)] = band_log[src0:src1]
    return patch


def cosine_flat(a: np.ndarray, b: np.ndarray) -> float:
    af = np.asarray(a, dtype=np.float64).ravel()
    bf = np.asarray(b, dtype=np.float64).ravel()
    denom = float(np.linalg.norm(af) * np.linalg.norm(bf))
    if denom < 1e-12:
        return 0.0
    return float(af @ bf / denom)


def patch_similarity_at(band_log: np.ndarray, onset_sample: int, hop: int,
                        ref_patch: np.ndarray, shifts: tuple[int, ...] = (-2, -1, 0, 1, 2),
                        ) -> tuple[float, int]:
    """候选起音处与参考补丁的最大余弦相似度（允许 ±shifts 帧对齐微调）。"""
    f0 = frame_of_sample(onset_sample, hop)
    best = -1.0
    best_shift = 0
    for sh in shifts:
        patch = extract_patch(band_log, f0 + sh, ref_patch.shape[0])
        score = cosine_flat(patch, ref_patch)
        if score > best:
            best, best_shift = score, sh
    return best, best_shift


def scan_patch_response(band_log: np.ndarray, ref_patch: np.ndarray) -> np.ndarray:
    """全片滑动补丁余弦响应；resp[i] 表示从第 i 帧开始的补丁与参考的相似度。"""
    t = ref_patch.shape[0]
    n_frames = band_log.shape[0]
    if n_frames < t:
        return np.array([cosine_flat(extract_patch(band_log, 0, t), ref_patch)])
    windows = np.lib.stride_tricks.sliding_window_view(band_log, t, axis=0)
    # windows shape: (n_frames-t+1, n_bands, t) -> 转成 (N, t, n_bands)
    w = np.transpose(windows, (0, 2, 1)).astype(np.float64, copy=False)
    ref = ref_patch.astype(np.float64, copy=False)
    numer = np.einsum("itb,tb->i", w, ref, optimize=True)
    norm_w = np.sqrt(np.einsum("itb,itb->i", w, w, optimize=True))
    norm_r = float(np.linalg.norm(ref))
    return numer / (norm_w * norm_r + 1e-12)


def signature_window(env: np.ndarray, start_frame: int, k_frames: int) -> np.ndarray:
    """取从 start_frame 起 k 帧的谱包络均值（攻击段音色签名，越界补零后平均）。"""
    n_total, n_bands = env.shape
    acc = np.zeros(n_bands, dtype=np.float64)
    count = 0
    for t in range(k_frames):
        f = start_frame + t
        if 0 <= f < n_total:
            acc += env[f]
            count += 1
    return acc / count if count else acc


def signature_similarity_at(env: np.ndarray, onset_sample: int, hop: int,
                           ref_signature: np.ndarray, k_frames: int = 4,
                           shifts: tuple[int, ...] = (-2, -1, 0, 1, 2)) -> float:
    """候选起音处攻击段签名与参考签名的最大余弦（允许帧对齐微调）。"""
    f0 = frame_of_sample(onset_sample, hop)
    best = -1.0
    for sh in shifts:
        sig = signature_window(env, f0 + sh, k_frames)
        best = max(best, cosine_flat(sig, ref_signature))
    return best


def scan_signature_response(env: np.ndarray, ref_signature: np.ndarray,
                            k_frames: int = 4) -> np.ndarray:
    """滑动攻击段签名余弦响应；resp[i] 对应从第 i 帧起的 k 帧平均签名。"""
    n_frames = env.shape[0]
    if n_frames < k_frames:
        return np.array([cosine_flat(signature_window(env, 0, k_frames),
                                    ref_signature)])
    windows = np.lib.stride_tricks.sliding_window_view(env, k_frames, axis=0)
    # (N, n_bands, k) -> 对 k 求均值 -> (N, n_bands)
    sigs = windows.mean(axis=2).astype(np.float64)
    ref = ref_signature.astype(np.float64)
    norm_s = np.linalg.norm(sigs, axis=1)
    norm_r = float(np.linalg.norm(ref))
    return (sigs @ ref) / (norm_s * norm_r + 1e-12)
