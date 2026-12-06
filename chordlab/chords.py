"""24 个三和弦标签（12 根音 × 大三/小三）+ 无和弦的模板与评分。

评分使用音名证据向量与三和弦模板的余弦相似度：
- 模板是音级集合（和弦音为 1），因此对转位不敏感——根音由和弦集合推断；
- 缺少和弦音时余弦自然下降（单音只会得到 1/√3 左右），
  配合 ``segment`` 的持续音检测区分「单音」与「和弦」。
"""

from __future__ import annotations

import math
from typing import Dict, List, Sequence, Tuple

from .notes import PITCH_NAMES, NO_CHORD, label_key

# 固定顺序：根音 C..B，每个根音先大三后小三
CHORD_KEYS: List[str] = []
for pc in range(12):
    CHORD_KEYS.append(label_key(pc, "maj"))
    CHORD_KEYS.append(label_key(pc, "min"))

KEY_INDEX: Dict[str, int] = {k: i for i, k in enumerate(CHORD_KEYS)}

# 每个标签对应的音级集合
TEMPLATE_PCS: Dict[str, Tuple[int, ...]] = {}
for pc in range(12):
    TEMPLATE_PCS[label_key(pc, "maj")] = (pc, (pc + 4) % 12, (pc + 7) % 12)
    TEMPLATE_PCS[label_key(pc, "min")] = (pc, (pc + 3) % 12, (pc + 7) % 12)

_TEMPLATE_VECTORS: Dict[str, List[float]] = {}
for _k, _pcs in TEMPLATE_PCS.items():
    v = [0.0] * 12
    for p in _pcs:
        v[p] = 1.0
    _TEMPLATE_VECTORS[_k] = v

# 预计算模板范数（二值模板均为 √3）
TEMPLATE_NORM = math.sqrt(3.0)


def template_vector(key: str) -> List[float]:
    return list(_TEMPLATE_VECTORS[key])


def cosine(a: Sequence[float], b: Sequence[float]) -> float:
    dot = 0.0
    na = 0.0
    nb = 0.0
    for x, y in zip(a, b):
        dot += x * y
        na += x * x
        nb += y * y
    if na <= 1e-12 or nb <= 1e-12:
        return 0.0
    return dot / (math.sqrt(na) * math.sqrt(nb))


def score_chords(chroma: Sequence[float]) -> List[Tuple[str, float]]:
    """返回 24 个和弦标签按余弦分降序排列的 [(key, score), ...]。"""
    ranked = [(k, cosine(chroma, _TEMPLATE_VECTORS[k])) for k in CHORD_KEYS]
    ranked.sort(key=lambda kv: (-kv[1], KEY_INDEX[kv[0]]))
    return ranked


def score_vector(chroma: Sequence[float]) -> List[float]:
    """按 ``CHORD_KEYS`` 顺序返回 24 个分数（便于逐帧轨迹导出/JS 移植）。"""
    return [cosine(chroma, _TEMPLATE_VECTORS[k]) for k in CHORD_KEYS]


def top_candidates(chroma: Sequence[float], top_k: int = 5) -> List[Dict[str, object]]:
    """供报告/CSV 使用的前 K 候选。"""
    ranked = score_chords(chroma)[:top_k]
    return [
        {"key": k, "display": _display(k), "score": round(float(s), 4)}
        for k, s in ranked
    ]


def _display(key: str) -> str:
    from .notes import label_display

    return label_display(key)


def pitch_class_ranking(pc_evidence: Sequence[float], top_k: int = 6) -> List[Tuple[str, float]]:
    """音名证据本身的排序（「原本排序靠前的音名」）。"""
    order = sorted(range(12), key=lambda p: (-pc_evidence[p], p))
    total = sum(pc_evidence) or 1.0
    return [(PITCH_NAMES[p], pc_evidence[p] / total) for p in order[:top_k]]


__all__ = [
    "CHORD_KEYS",
    "NO_CHORD",
    "TEMPLATE_PCS",
    "cosine",
    "score_chords",
    "score_vector",
    "top_candidates",
    "pitch_class_ranking",
]
