"""眼序诊断。

视差定义 dx = rx - lx(右眼匹配点 x 减左眼点 x)。正常并排采集通常
近物 dx 更负、远物趋近 0。用户通过区域文件声明正常眼序下近物视差
符号 expected_near_sign 以及 near/far 区域, 工具按实测中位数判断:

* 实测近物符号与声明一致, 且近远视差排序合理  -> 眼序正常
* 符号整体反转且近远排序同时反转              -> 两眼装反(swap)
* 只有一类深度 / 点数不足 / 没有声明符号       -> 待人工确认
单凭一小块遮挡或单一区域不下结论。
"""

from __future__ import annotations

from dataclasses import dataclass

from .geometry import median
from .imaging import Match
from .regions import RegionSpec

MIN_DEPTH_POINTS = 2      # 每类深度至少这么多点才纳入判断
SIGN_MARGIN = 0.5         # |中位视差| 小于它视为符号不明确(像素)
NEAR_FAR_MARGIN = 1.0     # 近远中位视差差距小于它视为无深度对照


@dataclass
class EyeOrderVerdict:
    verdict: str           # normal / swapped / manual
    near_median: float
    far_median: float
    n_near: int
    n_far: int
    expected_near_sign: str | None
    detail: str


def diagnose_eye_order(matches: list[Match],
                       spec: RegionSpec) -> EyeOrderVerdict:
    near = [m.dx for m in matches
            if m.depth == "near" and m.confidence in ("high", "medium")]
    far = [m.dx for m in matches
           if m.depth == "far" and m.confidence in ("high", "medium")]
    sign = spec.expected_near_sign

    empty = EyeOrderVerdict(
        verdict="manual", near_median=float("nan"), far_median=float("nan"),
        n_near=len(near), n_far=len(far), expected_near_sign=sign,
        detail="",
    )

    if sign is None:
        empty.detail = "未声明 expected_near_sign, 眼序待人工确认"
        return empty
    if len(near) < MIN_DEPTH_POINTS:
        empty.detail = (f"近物区域可靠点不足({len(near)} < {MIN_DEPTH_POINTS}),"
                        "眼序待人工确认")
        return empty

    near_med = median(near)
    far_med = median(far) if len(far) >= MIN_DEPTH_POINTS else float("nan")

    if abs(near_med) < SIGN_MARGIN:
        empty.near_median = near_med
        empty.far_median = far_med
        empty.detail = (f"近物中位视差 {near_med:+.2f}px 接近零, "
                        "符号不明确, 眼序待人工确认")
        return empty

    observed_sign = "+" if near_med > 0 else "-"

    # 无远物对照: 只能按声明符号判断, 明确标注证据较弱。
    if len(far) < MIN_DEPTH_POINTS or abs(near_med - far_med) < NEAR_FAR_MARGIN:
        if observed_sign == sign:
            return EyeOrderVerdict(
                "normal", near_med, far_med, len(near), len(far), sign,
                f"近物视差符号 {observed_sign} 与声明 {sign} 一致;"
                "缺少远物深度对照, 结论强度有限",
            )
        return EyeOrderVerdict(
            "swapped", near_med, far_med, len(near), len(far), sign,
            f"近物视差符号 {observed_sign} 与声明 {sign} 相反;"
            "缺少远物深度对照, 建议人工复核",
        )

    # 近远对照齐全。注意: 眼序互换只翻转视差符号, 近物|视差|依然大于
    # 远物(深度几何不变), 因此正确判据是"符号相反 + 深度大小排序保持"。
    depth_magnitude_ok = abs(near_med) > abs(far_med) + NEAR_FAR_MARGIN * 0.5
    if observed_sign == sign and depth_magnitude_ok:
        return EyeOrderVerdict(
            "normal", near_med, far_med, len(near), len(far), sign,
            f"近物中位视差 {near_med:+.2f}px、远物 {far_med:+.2f}px, "
            f"符号 {observed_sign} 与声明一致且近远深度排序合理",
        )
    if observed_sign != sign and depth_magnitude_ok:
        return EyeOrderVerdict(
            "swapped", near_med, far_med, len(near), len(far), sign,
            f"近物中位视差 {near_med:+.2f}px、远物 {far_med:+.2f}px, "
            "两眼视差符号整体反转而近远深度排序保持, 判定两眼装反",
        )
    return EyeOrderVerdict(
        "manual", near_med, far_med, len(near), len(far), sign,
        f"近物视差符号 {observed_sign}(声明 {sign})且近远深度排序异常, "
        "证据冲突, 眼序待人工确认",
    )
