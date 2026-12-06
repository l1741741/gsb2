"""参考音频加载与音色补丁匹配。

正参考：从同次录音选出的军鼓短片段（可有几枚，不同力度/麦克风距离）。
负参考：明确“不该报”的片段（如踩镲）。
参考与主文件采样率不一致时线性重采样到主速率，并在结果中注明。
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .features import (DEFAULT_HOP, DEFAULT_N_FFT, DEFAULT_N_BANDS,
                      compute_features, signature_window)
from .wavfile import Audio, read_wav, resample_linear

SIGNATURE_FRAMES = 4  # 约 23ms@hop256：只取攻击段，避免前一次尾音污染音色


@dataclass
class RefTemplate:
    path: str
    kind: str                 # "positive" | "negative"
    name: str
    source_sr: int
    sr: int
    onset_sample: int         # 对齐到主文件采样率后的参考起音（参考自身坐标）
    patch: np.ndarray         # (T, n_bands) 对数谱包络补丁（扫描/展示用）
    signature: np.ndarray     # (n_bands,) 攻击段平均谱签名（打分用）
    resampled: bool = False

    @property
    def stem(self) -> str:
        return Path(self.path).stem


def patch_frames_for_sr(sr: int, hop: int = DEFAULT_HOP,
                        patch_len_s: float = 0.12) -> int:
    return max(12, int(round(patch_len_s * sr / hop)))


def detect_ref_onset(audio_float: np.ndarray, sr: int) -> int:
    """在参考片段内找最强起音点（参考通常只含一次击打，开头可能有少量静音）。"""
    from .features import attack_curve, pick_peaks
    atk = attack_curve(audio_float, sr)
    min_dist = int(0.02 * sr)
    floor = 0.05 * float(atk.max()) if atk.size else 0.0
    peaks = pick_peaks(atk, min_distance=min_dist, floor=floor)
    if peaks.size == 0:
        return int(np.argmax(np.abs(audio_float))) if audio_float.size else 0
    return int(peaks[np.argmax(atk[peaks])])


def load_reference(path: str | Path, kind: str, target_sr: int,
                   n_fft: int = DEFAULT_N_FFT, hop: int = DEFAULT_HOP,
                   n_bands: int = DEFAULT_N_BANDS,
                   patch_len_s: float = 0.12) -> RefTemplate:
    audio: Audio = read_wav(path, require_rate=False)
    x = audio.float
    resampled = False
    if audio.sample_rate != target_sr:
        x = resample_linear(x, audio.sample_rate, target_sr)
        resampled = True
    onset = detect_ref_onset(x, target_sr)
    feats = compute_features(x, target_sr, n_fft=n_fft, hop=hop, n_bands=n_bands)
    t_frames = patch_frames_for_sr(target_sr, hop, patch_len_s)
    f0 = int(round(onset / hop))
    from .features import extract_patch
    # 使用宽度归一化的对数谱包络补丁（音色形状），而非电平求和包络
    patch = extract_patch(feats.env, f0, t_frames)
    signature = signature_window(feats.env, f0, SIGNATURE_FRAMES)
    return RefTemplate(
        path=str(path), kind=kind, name=Path(str(path)).name,
        source_sr=audio.sample_rate, sr=target_sr, onset_sample=onset,
        patch=patch, signature=signature, resampled=resampled,
    )


def load_references(paths: list[str] | None, kind: str, target_sr: int,
                    **kw) -> list[RefTemplate]:
    return [load_reference(p, kind, target_sr, **kw) for p in (paths or [])]


def reference_cross_similarity(pos: list[RefTemplate],
                                neg: list[RefTemplate]) -> dict:
    """参考健康检查：正/负参考之间、正参考彼此之间的攻击签名相似度。"""
    from .features import cosine_flat
    cross: list[dict] = []
    for p in pos:
        for n in neg:
            cross.append({"positive": p.name, "negative": n.name,
                          "similarity": cosine_flat(p.signature, n.signature)})
    pos_pairs: list[dict] = []
    for i in range(len(pos)):
        for j in range(i + 1, len(pos)):
            pos_pairs.append({"a": pos[i].name, "b": pos[j].name,
                              "similarity": cosine_flat(pos[i].signature,
                                                        pos[j].signature)})
    return {"pos_neg_cross": cross, "positive_pairs": pos_pairs}


def score_at_candidate(env: np.ndarray, onset_sample: int, hop: int,
                       refs: list[RefTemplate],
                       k_frames: int = SIGNATURE_FRAMES
                       ) -> tuple[float, str, float, str, list]:
    """候选攻击段签名与各参考的最大余弦。

    返回 (最佳分, 最佳名, 次佳分, 次佳名, 全部分数 [(name,kind,score)])。
    """
    from .features import signature_similarity_at
    scored = []
    for r in refs:
        s = signature_similarity_at(env, onset_sample, hop, r.signature,
                                    k_frames=k_frames)
        scored.append((r.name, r.kind, s))
    scored.sort(key=lambda t: -t[2])
    if not scored:
        return 0.0, "", 0.0, "", []
    best = scored[0]
    second = scored[1] if len(scored) > 1 else ("", "", 0.0)
    return best[2], best[0], second[2], second[0], scored
