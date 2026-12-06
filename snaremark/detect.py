"""检测流水线：起音候选 + 参考音色匹配 -> 打分 -> 阈值/最小间隔决策 -> 复核标签。

设计要点（对应题面）:
* “新起音”与“参考音色线索”是两条独立证据，分别落在 onset_strength 与
  ref_score/neg_score 列，match_score 是可由参数调节的融合分；
* 候选起点为样本号；峰值给出本地峰值样本与电平；
* 最小击打间隔用按分值贪心的 NMS 执行：间距大于 min_gap 的两次击打
  即使前一次尾音仍在（起音曲线仍有独立峰值）也会分别保留；
* 接近削波、正/负参考过于相似、候选在两类音色间模糊时打 review 标签，
  标签不自动丢弃候选，留待录音师回听。
"""
from __future__ import annotations

import dataclasses
import json
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from .features import (DEFAULT_HOP, DEFAULT_N_BANDS, DEFAULT_N_FFT,
                       compute_features, pick_onset_peaks)
from .matcher import (RefTemplate, load_references,
                      reference_cross_similarity, score_at_candidate)
from .wavfile import Audio, clip_info


@dataclass
class DetectParams:
    """所有可调检测/交接参数；可由 JSON 覆盖（from_json）。"""
    threshold: float = 0.50          # 融合分接受阈值
    min_gap: float = 0.05            # 最短击打间隔（秒）
    lead: float = 0.06               # 导出短 WAV 的前导（秒）
    tail: float = 0.35               # 导出短 WAV 的尾长（秒）
    start: float | None = None       # 大致工作区间起点（秒）
    end: float | None = None         # 大致工作区间终点（秒）
    start_sample: int | None = None  # 工作区间起点（采样号，优先于 start）
    end_sample: int | None = None    # 工作区间终点（采样号，优先于 end）
    n_fft: int = DEFAULT_N_FFT
    hop: int = DEFAULT_HOP
    n_bands: int = DEFAULT_N_BANDS
    patch_len_s: float = 0.12       # 参考音色补丁长度
    merge_tol_s: float = 0.03        # 同一击打多通道种子的合并容差
    pick_gap_s: float = 0.025        # 起音峰值最小帧间距（秒）
    flux_floor_ratio: float = 0.10  # 起音通量绝对下限（相对 p99 尺度）
    flux_prom_ratio: float = 0.06   # 起音峰相对局部均值的突出度
    onset_local_s: float = 0.12     # 局部均值窗长（秒）
    w_onset: float = 0.20            # 融合权重：新起音强度
    w_ref: float = 0.85             # 融合权重：正参考音色匹配
    w_neg: float = 0.65              # 融合权重：负参考（不该报音色）惩罚
    score_bias: float = 0.0
    ambiguity_margin: float = 0.20  # pos-best 与 neg-best 差小于此 -> 音色模糊
    ref_cross_warn: float = 0.85    # 正/负参考签名相似度高于此 -> 参考集告警
    ref_dup_warn: float = 0.995     # 正参考彼此过于相似（信息提示）

    def to_dict(self) -> dict:
        return dataclasses.asdict(self)

    @classmethod
    def from_dict(cls, data: dict | None) -> "DetectParams":
        if not data:
            return cls()
        known = {f.name for f in dataclasses.fields(cls)}
        return cls(**{k: v for k, v in data.items() if k in known})

    @classmethod
    def from_json(cls, path: str | Path | None) -> "DetectParams":
        if not path:
            return cls()
        return cls.from_dict(json.loads(Path(path).read_text(encoding="utf-8")))


@dataclass
class Candidate:
    cid: str
    onset_sample: int
    onset_time_s: float
    peak_sample: int = 0
    peak_amplitude: int = 0
    peak_dbfs: float = float("-inf")
    low_band_ratio: float = 0.0
    onset_strength: float = 0.0
    attack_value: float = 0.0
    flux_value: float = 0.0
    ref_score: float = 0.0
    ref_id: str = ""
    ref_score_2: float = 0.0
    ref_id_2: str = ""
    neg_score: float = 0.0
    neg_id: str = ""
    match_score: float = 0.0
    source: str = "attack"
    tags: list[str] = field(default_factory=list)
    decision: str = "candidate"
    hit_id: str = ""
    suppressed_by: str = ""
    # 分段导出后回填
    clip_file: str = ""
    clip_start_sample: int = 0
    clip_end_sample: int = 0
    shortened_at_start: bool = False
    shortened_at_end: bool = False
    overlap_with: str = ""
    overlap_detail: str = ""


@dataclass
class DetectionResult:
    audio: Audio
    params: DetectParams
    candidates: list[Candidate]
    pos_refs: list[RefTemplate]
    neg_refs: list[RefTemplate]
    reference_tags: list[str]
    reference_info: list[str] = field(default_factory=list)
    ref_health: dict = field(default_factory=dict)
    range_samples: tuple[int, int] = (0, 0)
    atk_scale: float = 1.0
    flux_scale: float = 1.0

    @property
    def accepted(self) -> list[Candidate]:
        return [c for c in self.candidates if c.decision == "accepted"]


def resolve_range(audio: Audio, p: DetectParams) -> tuple[int, int]:
    n, sr = audio.n_samples, audio.sample_rate
    if p.start_sample is not None:
        s0 = int(p.start_sample)
    elif p.start is not None:
        s0 = int(round(p.start * sr))
    else:
        s0 = 0
    if p.end_sample is not None:
        s1 = int(p.end_sample)
    elif p.end is not None:
        s1 = int(round(p.end * sr))
    else:
        s1 = n
    s0 = max(0, min(s0, n))
    s1 = max(0, min(s1, n))
    if s1 <= s0:
        raise ValueError(f"工作区间无效: [{s0}, {s1}]，文件共 {n} 样本")
    return s0, s1


def _smooth(v: np.ndarray, window: int) -> np.ndarray:
    window = max(1, int(window))
    if window <= 1 or v.size == 0:
        return v
    k = np.ones(window, dtype=np.float64) / window
    return np.convolve(v, k, mode="same")


def _cluster_seeds(seeds: list[dict], tol_samples: int) -> list[list[dict]]:
    """按时间排序后做锚点聚类：新种子与当前簇最早种子相距 <= tol 才并入。

    不用“与上一个种子比较”的链式规则，避免衰减段的连续子峰把两个
    相距数十毫秒的不同击打串成一簇。
    """
    seeds = sorted(seeds, key=lambda d: d["o"])
    clusters: list[list[dict]] = []
    for seed in seeds:
        if clusters and seed["o"] - clusters[-1][0]["o"] <= tol_samples:
            clusters[-1].append(seed)
        else:
            clusters.append([seed])
    return clusters


def _refine_onset(atk: np.ndarray, coarse: int, radius: int) -> int:
    """在 coarse 附近用原始起音曲线找最尖的上升点。"""
    lo = max(0, coarse - radius)
    hi = min(atk.shape[0], coarse + radius + 1)
    if hi <= lo:
        return int(coarse)
    return lo + int(np.argmax(atk[lo:hi]))


def run_detection(audio: Audio,
                  pos_refs: list[RefTemplate],
                  neg_refs: list[RefTemplate],
                  params: DetectParams | None = None) -> DetectionResult:
    p = params or DetectParams()
    sr, n = audio.sample_rate, audio.n_samples
    x = audio.float
    pcm = audio.pcm
    feats = compute_features(x, sr, n_fft=p.n_fft, hop=p.hop, n_bands=p.n_bands)
    s0, s1 = resolve_range(audio, p)

    atk_raw = feats.attack
    # 主起音通道用高频通量：新击打的噪声/棒击瞬态集中在 1.5kHz 以上，
    # 前一次军鼓尾音的低中频腔体衰减不会把近距弱击淹没成平台。
    flux_raw = feats.flux_hf
    atk_scale = max(float(atk_raw[s0:s1].max()), 1e-9)
    fr0 = max(0, s0 // p.hop)
    fr1 = min(flux_raw.shape[0], s1 // p.hop + 1)
    flux_scale = max(float(flux_raw[fr0:fr1].max()), 1e-9)

    merge_tol = int(round(p.merge_tol_s * sr))

    seeds: list[dict] = []

    # 主种子通道：带局部突出度的高频频谱通量峰值。它对“新攻击”敏感、
    # 对衰减尾音上的随机小峰不敏感；样本级起音曲线仅用于把帧峰值
    # 细化到样本号并提供起音强度。
    flux_frames = pick_onset_peaks(
        flux_raw, sr, p.hop,
        min_gap_s=p.pick_gap_s, abs_ratio=p.flux_floor_ratio,
        prom_ratio=p.flux_prom_ratio, local_s=p.onset_local_s)
    for f in flux_frames:
        if not (fr0 <= f <= fr1):
            continue
        # 通量峰帧 f 的窗为 [f*hop, f*hop+n_fft)，起音通常落在窗中心附近
        # （帧间差分在起音进入 Hann 窗中部时最强），故以窗中心为粗估点，
        # 再用样本级起音曲线在 ±(n_fft/2+hop) 内细化到采样号。
        coarse = int(f) * p.hop + p.n_fft // 2
        o = _refine_onset(atk_raw, coarse, radius=p.n_fft // 2 + p.hop)
        ff = min(flux_raw.shape[0] - 1, int(f))
        seeds.append({"o": int(o), "atk": float(atk_raw[o]),
                      "flux": float(flux_raw[ff]), "source": "flux"})

    if not seeds:
        raise RuntimeError("未生成任何候选种子；请放宽检测参数或检查工作区间")

    candidates: list[Candidate] = []
    for cluster in _cluster_seeds(seeds, merge_tol):
        rep = max(cluster, key=lambda d: d["atk"])
        o = int(rep["o"])
        atk_val = max(d["atk"] for d in cluster)
        flux_val = max(d["flux"] for d in cluster)
        sources = sorted({d["source"].split(":")[0] for d in cluster})
        source = "+".join(sources) if len(sources) > 1 else sources[0]

        # 本地峰值：起点前 5ms ~ 后 60ms 窗口内绝对幅度最大的样本
        pk_lo = max(0, o - int(0.005 * sr))
        pk_hi = min(n, o + int(0.06 * sr))
        seg = pcm[pk_lo:pk_hi]
        rel = int(np.argmax(np.abs(seg))) if seg.size else 0
        peak_sample = pk_lo + rel
        peak_amp = int(pcm[peak_sample]) if pcm.size else 0
        peak_dbfs = float(20.0 * np.log10(max(abs(peak_amp), 1) / 32768.0))

        # 低中频能量占比（可解释的军鼓腔体线索，写入 CSV 供工程师核对）
        f0 = max(0, int(round(o / p.hop)))
        low_frames = max(1, int(round(0.08 * sr / p.hop)))
        be = feats.band[f0:min(feats.band.shape[0], f0 + low_frames)]
        centers = np.sqrt(feats.band_edges[:-1] * feats.band_edges[1:])
        low_mask = centers < 400.0
        total_e = float(be.sum())
        low_ratio = float(be[:, low_mask].sum() / total_e) if total_e > 1e-9 else 0.0

        onset_n = float(np.clip(
            0.5 * (atk_val / atk_scale) + 0.5 * (flux_val / flux_scale), 0.0, 1.0))

        ref_score, ref_id, ref2, ref2_id, _ = score_at_candidate(
            feats.env, o, p.hop, pos_refs)
        if neg_refs:
            neg_score, neg_id, _, _, _ = score_at_candidate(
                feats.env, o, p.hop, neg_refs)
        else:
            neg_score, neg_id = 0.0, ""

        match = float(np.clip(
            p.w_onset * onset_n + p.w_ref * ref_score
            - p.w_neg * neg_score + p.score_bias, 0.0, 1.0))

        tags: list[str] = []
        # 削波/近削波标签：用实际导出范围判断，保证与短 WAV 边界一致
        cs = max(0, o - int(round(p.lead * sr)))
        ce = min(n, o + int(round(p.tail * sr)))
        info = clip_info(pcm[cs:ce])
        if info["clipped"] or info["near_clip"]:
            tags.append("review_clip")
        if neg_refs and abs(ref_score - neg_score) < p.ambiguity_margin:
            tags.append("review_timbre")

        candidates.append(Candidate(
            cid="", onset_sample=o, onset_time_s=o / sr,
            peak_sample=int(peak_sample), peak_amplitude=peak_amp,
            peak_dbfs=peak_dbfs, low_band_ratio=low_ratio,
            onset_strength=onset_n, attack_value=float(atk_val),
            flux_value=float(flux_val),
            ref_score=float(ref_score), ref_id=ref_id,
            ref_score_2=float(ref2), ref_id_2=ref2_id,
            neg_score=float(neg_score), neg_id=neg_id,
            match_score=match, source=source, tags=tags,
        ))

    candidates.sort(key=lambda c: c.onset_sample)
    for i, c in enumerate(candidates, 1):
        c.cid = f"C{i:04d}"

    # 参考集健康检查：两种参考过于相似 -> 运行级告警 + 全部候选回听标签；
    # 几枚正参考彼此很像只是“参考同源”的信息提示，不算错误。
    health = reference_cross_similarity(pos_refs, neg_refs)
    ref_tags: list[str] = []
    ref_info: list[str] = []
    cross_max = max((d["similarity"] for d in health["pos_neg_cross"]), default=0.0)
    refs_similar = bool(neg_refs and cross_max >= p.ref_cross_warn)
    if refs_similar:
        ref_tags.append("refs_pos_neg_similar")
        for c in candidates:
            if "review_refs_similar" not in c.tags:
                c.tags.append("review_refs_similar")
    pos_max = max((d["similarity"] for d in health["positive_pairs"]), default=0.0)
    if len(pos_refs) >= 2 and pos_max >= p.ref_dup_warn:
        ref_info.append("refs_pos_near_duplicate")

    _apply_decisions(candidates, p)

    for i, c in enumerate([c for c in candidates if c.decision == "accepted"], 1):
        c.hit_id = f"H{i:04d}"

    return DetectionResult(
        audio=audio, params=p, candidates=candidates,
        pos_refs=pos_refs, neg_refs=neg_refs,
        reference_tags=ref_tags, reference_info=ref_info, ref_health=health,
        range_samples=(s0, s1), atk_scale=atk_scale, flux_scale=flux_scale)


def _apply_decisions(candidates: list[Candidate], p: DetectParams) -> None:
    """阈值过滤 + 按分值贪心的最小间隔 NMS（时间坐标比较，与采样率无关）。"""
    passing = [c for c in candidates if c.match_score >= p.threshold]
    passing.sort(key=lambda c: (-c.match_score, c.onset_sample))
    accepted: list[Candidate] = []
    for c in passing:
        blocker = None
        for a in accepted:
            if abs(c.onset_time_s - a.onset_time_s) < p.min_gap:
                blocker = a
                break
        if blocker is None:
            c.decision = "accepted"
            accepted.append(c)
        else:
            c.decision = "suppressed_gap"
            c.suppressed_by = blocker.cid
    for c in candidates:
        if c.decision not in ("accepted", "suppressed_gap"):
            c.decision = "filtered_threshold"


def load_refs_for_detect(audio: Audio, pos_paths: list[str], neg_paths: list[str],
                         p: DetectParams) -> tuple[list[RefTemplate], list[RefTemplate]]:
    kw = dict(n_fft=p.n_fft, hop=p.hop, n_bands=p.n_bands,
              patch_len_s=p.patch_len_s)
    pos = load_references(pos_paths, "positive", audio.sample_rate, **kw)
    neg = load_references(neg_paths, "negative", audio.sample_rate, **kw)
    return pos, neg
