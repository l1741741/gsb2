#!/usr/bin/env python3
"""端到端核对：用 make_fixture 生成的未受损参考检验补图结果。

检查项：
1. 遮罩外像素与受损输入逐像素相同（工具硬约束）；样例中受损图遮罩外也应与真值一致；
2. 跨明暗边界的笔直分区线在修补后位置/角度连续， crossing 局部剖面与真值吻合；
3. 修补区域织纹方向与真值/邻域一致，主尺度（织距）与生成参数相符；
4. 遮罩内整体 PSNR/MAE；
5. 稀缺素材用例：未补遮罩应等于整个遮罩。

输出 verification.json 并在有硬性失败时以非零码退出。
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage as ndi

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from fabric_repair.analysis import (  # noqa: E402
    detect_zone_boundary_lines,
    zone_labels_from_tone,
    line_x_at_y,
    luminance,
    smooth_tone,
    structure_tensor_orientation,
    circular_mean_angle,
)
from fabric_repair.imaging import load_rgb, load_mask, save_mask  # noqa: E402


def angdiff(a, b):
    a = np.asarray(a, dtype=np.float64)
    b = np.asarray(b, dtype=np.float64)
    d = np.abs(a - b) % 180.0
    return np.minimum(d, 180.0 - d)


def load_gray(path: Path) -> np.ndarray:
    return np.asarray(Image.open(path).convert("L"), dtype=np.uint8)


def line_profile_strength(img_gray: np.ndarray, x: int, y0: int, y1: int,
                          half: int = 8) -> tuple[np.ndarray, np.ndarray]:
    """沿竖直分区线取平均横向梯度剖面，返回 x 坐标与梯度强度。"""
    band = img_gray[y0:y1, x - half:x + half + 1].astype(np.float32)
    grad = np.abs(np.diff(band, axis=1)).mean(axis=0)  # len = 2*half
    xs = np.arange(x - half, x + half)
    return xs, grad


def estimate_period_rois(rgb: np.ndarray, rois: list[tuple[int, int, int, int]]) -> float:
    gray = luminance(rgb)
    periods = []
    win = np.hanning(64).astype(np.float32)
    win2 = win[:, None] * win[None, :]
    for (x0, y0, x1, y1) in rois:
        block = gray[y0:y1, x0:x1].astype(np.float32)
        if block.shape[0] < 32 or block.shape[1] < 32:
            continue
        hp = block - ndi.gaussian_filter(block, sigma=2.0)
        hp = hp[:64, :64] * win2[:hp.shape[0], :hp.shape[1]]
        spec = np.abs(np.fft.rfft2(hp)) ** 2
        spec[0, 0] = 0
        k_lo, k_hi = 2, 18
        band = spec[k_lo:k_hi + 1, :]
        ky, kx = np.unravel_index(np.argmax(band), band.shape)
        ky += k_lo
        cycles = max(ky, int(min(kx, hp.shape[1] - kx)))
        if cycles > 0:
            periods.append(hp.shape[0] / cycles)
    return float(np.median(periods)) if periods else float("nan")


def verify_fabric(fab: Path, outdir: Path, checks: list, thresholds: dict) -> dict:
    meta = json.loads((fab / "meta.json").read_text(encoding="utf-8"))
    truth = load_rgb(fab / "source.png")
    damaged = load_rgb(fab / "damaged.png")
    mask = load_mask(fab / "mask.png", shape=truth.shape[:2])
    line_x = int(meta["partition"]["line_x"])
    phi = float(meta["weave"]["direction_deg"])
    period_true = float(meta["weave"]["period_px"])

    result_paths = {
        "auto": outdir / "result_auto.png",
        "ref": outdir / "result_ref.png",
    }
    verdicts = {}
    for tag, rp in result_paths.items():
        if not rp.exists():
            continue
        result = load_rgb(rp)
        v: dict = {"path": str(rp)}

        # 1) 遮罩外逐像素一致
        outside = ~mask
        exact_out = bool(np.array_equal(result[outside], damaged[outside]))
        v["outside_mask_exact_vs_damaged"] = exact_out
        checks.append((f"[{tag}] 遮罩外像素与受损输入逐像素一致", exact_out,
                       f"diff_pixels={int((result[outside] != damaged[outside]).any(axis=1).sum()) if result.shape==damaged.shape else 'shape'}"))
        fixture_intact = bool(np.array_equal(damaged[outside], truth[outside]))
        v["fixture_damaged_outside_eq_truth"] = fixture_intact
        checks.append((f"[{tag}] 样例遮罩外受损图==未受损参考", fixture_intact, ""))

        # 未补遮罩文件与报告一致
        unf_path = outdir / f"result_{tag if tag=='auto' else 'ref'}_unfilled.png"
        # 实际命名：auto -> result_auto_unfilled.png；ref -> result_ref_unfilled.png
        if not unf_path.exists():
            unf_path = outdir / ("result_auto_unfilled.png" if tag == "auto" else "result_ref_unfilled.png")
        unf = load_mask(unf_path, shape=mask.shape) if unf_path.exists() else np.zeros_like(mask)
        v["unfilled_pixels"] = int(unf.sum())
        checks.append((f"[{tag}] 自动模式无未补像素" if tag == "auto" else
                       f"[{tag}] 参考模式无未补像素", int(unf.sum()) == 0,
                       f"unfilled={int(unf.sum())}"))

        # 2) 分区线连续性：在完整结果上重建色调分区，取边界直线
        gray_res = luminance(result)
        tone_res = smooth_tone(gray_res, np.ones(mask.shape, dtype=bool), sigma=9.0)
        zone_res, _c, _t = zone_labels_from_tone(tone_res, np.ones(mask.shape, dtype=bool))
        lines = detect_zone_boundary_lines(zone_res)
        v["detected_lines"] = [ln.to_json() for ln in lines]
        line_ok = False
        line_detail = "未检测到分区线"
        check_y = meta["partition"].get("cross_y", 260)
        for ln in lines:
            x_at = line_x_at_y(ln, check_y)
            if abs(ln.angle_deg - 90.0) < thresholds["line_angle_tol"] and \
               abs(x_at - line_x) < thresholds["line_rho_tol"]:
                line_ok = True
                line_detail = (f"angle={ln.angle_deg:.2f} x@{check_y}={x_at:.2f} "
                               f"inliers={ln.inliers}")
                break
        checks.append((f"[{tag}] 修补后竖直分区线角度/位置连续", line_ok, line_detail))

        # crossing 局部剖面（s2 与分区线交点约 (384,189)）
        y0, y1 = 176, 202
        xs_t, prof_t = line_profile_strength(luminance(truth), line_x, y0, y1)
        xs_r, prof_r = line_profile_strength(gray_res, line_x, y0, y1)
        peak_t = int(np.argmax(prof_t))
        peak_r = int(np.argmax(prof_r))
        peak_pos_err = abs(xs_r[peak_r] - xs_t[peak_t])
        strength_ratio = float(prof_r[peak_r] / max(prof_t[peak_t], 1e-6))
        profile_corr = float(np.corrcoef(prof_t, prof_r)[0, 1]) if prof_t.std() > 1e-6 and prof_r.std() > 1e-6 else 0.0
        cross_mae = float(np.mean(np.abs(result[y0:y1, line_x-6:line_x+7].astype(np.float32)
                                         - truth[y0:y1, line_x-6:line_x+7].astype(np.float32))))
        cont_ok = (peak_pos_err <= 2 and strength_ratio >= 0.55 and profile_corr >= 0.80 and cross_mae <= 22)
        v["crossing_profile"] = {"peak_pos_err_px": peak_pos_err,
                                  "strength_ratio": round(strength_ratio, 3),
                                  "profile_corr": round(profile_corr, 3),
                                  "band_mae": round(cross_mae, 2)}
        checks.append((f"[{tag}] 跨线划痕处边线剖面接上", cont_ok,
                       f"peak_err={peak_pos_err}px ratio={strength_ratio:.2f} corr={profile_corr:.3f} MAE={cross_mae:.1f}"))

        # 3) 方向一致性
        ori_t, coh_t = structure_tensor_orientation(luminance(truth))
        ori_r, coh_r = structure_tensor_orientation(gray_res)
        m = mask
        ad = angdiff(ori_r[m], ori_t[m])
        w = np.clip(coh_r[m] + coh_t[m], 0, 2)
        ori_err_med = float(np.median(ad))
        ori_err_wmean = float(np.sum(ad * w) / max(w.sum(), 1e-9))
        ori_repaired = circular_mean_angle(ori_r[m], weights=coh_r[m])
        ori_meta_err = angdiff(ori_repaired, phi)
        v["orientation"] = {"median_angdiff_vs_truth": round(ori_err_med, 2),
                            "weighted_mean_angdiff": round(ori_err_wmean, 2),
                            "recovered_direction_deg": round(ori_repaired, 2),
                            "meta_direction_deg": phi,
                            "meta_error_deg": round(ori_meta_err, 2)}
        ori_ok = ori_err_med < thresholds["ori_median_tol"] and ori_meta_err < thresholds["ori_meta_tol"]
        checks.append((f"[{tag}] 修补区织纹方向与真值/设定一致", ori_ok,
                       f"median_err={ori_err_med:.2f}° meta_err={ori_meta_err:.2f}°"))

        # 尺度：沿各划痕 bbox 估周期
        rois = []
        lab, n = ndi.label(mask, structure=np.ones((3, 3), int))
        for cid in range(1, n + 1):
            ys, xs = np.nonzero(lab == cid)
            x0, x1 = max(int(xs.min()) - 18, 0), min(mask.shape[1], int(xs.max()) + 19)
            y0c, y1c = max(int(ys.min()) - 18, 0), min(mask.shape[0], int(ys.max()) + 19)
            rois.append((x0, y0c, x1, y1c))
        per = estimate_period_rois(result, rois)
        scale_ok = (not math.isnan(per)) and abs(per - period_true) <= thresholds["period_tol"]
        v["period_estimated_px"] = round(per, 2)
        checks.append((f"[{tag}] 修补区织纹尺度与邻域相符", scale_ok,
                       f"estimated={per:.2f}px meta={period_true}px"))

        # 4) 遮罩内整体质量
        diff = result[mask].astype(np.float64) - truth[mask].astype(np.float64)
        mse = float(np.mean(diff ** 2))
        mae = float(np.mean(np.abs(diff)))
        psnr = float(10 * math.log10(255 ** 2 / max(mse, 1e-12)))
        v["mask_quality"] = {"psnr_db": round(psnr, 2), "mae": round(mae, 2)}
        q_ok = psnr >= thresholds["psnr_mask"] and mae <= thresholds["mae_mask"]
        checks.append((f"[{tag}] 遮罩内与未受损参考接近", q_ok,
                       f"PSNR={psnr:.2f}dB MAE={mae:.2f}"))
        verdicts[tag] = v
    return verdicts


def verify_scarce(scarce: Path, outdir: Path, checks: list) -> dict:
    mask = load_mask(scarce / "mask.png")
    unf_path = outdir / "result_unfilled.png"
    if not unf_path.exists():
        unf_path = outdir / "scarce" / "result_unfilled.png"
    unf = load_mask(unf_path, shape=mask.shape) if unf_path.exists() else np.zeros_like(mask)
    ok = bool(np.array_equal(unf, mask))
    checks.append(("[scarce] 素材不足时未补遮罩==输入遮罩", ok,
                   f"mask={int(mask.sum())} unfilled={int(unf.sum())} path={unf_path}"))
    return {"mask_px": int(mask.sum()), "unfilled_px": int(unf.sum()), "path": str(unf_path)}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--fabric", type=Path, default=ROOT / "fixtures" / "fabric")
    ap.add_argument("--outdir", type=Path, default=ROOT / "demo_output" / "fabric")
    ap.add_argument("--scarce", type=Path, default=ROOT / "fixtures" / "scarce")
    ap.add_argument("--scarce-out", type=Path, default=ROOT / "demo_output" / "scarce")
    args = ap.parse_args()

    thresholds = {
        "line_angle_tol": 1.5,
        "line_rho_tol": 2.0,
        "ori_median_tol": 8.0,
        "ori_meta_tol": 6.0,
        "period_tol": 2.5,
        "psnr_mask": 26.0,
        "mae_mask": 14.0,
    }
    checks: list[tuple[str, bool, str]] = []
    fabric_verdicts = verify_fabric(args.fabric, args.outdir, checks, thresholds)
    scarce_verdict = verify_scarce(args.scarce, args.scarce_out, checks)

    print("=" * 78)
    print("核对结果")
    print("=" * 78)
    n_pass = 0
    for name, ok, detail in checks:
        mark = "PASS" if ok else "FAIL"
        if ok:
            n_pass += 1
        print(f"[{mark}] {name}  {detail}")
    print("-" * 78)
    print(f"{n_pass}/{len(checks)} 项通过")

    report = {"thresholds": thresholds, "checks": [
        {"name": n, "pass": bool(o), "detail": d} for n, o, d in checks
    ], "fabric": fabric_verdicts, "scarce": scarce_verdict}
    out_json = args.outdir.parent / "verification.json"
    out_json.parent.mkdir(parents=True, exist_ok=True)

    def _json_default(o):
        if isinstance(o, np.integer):
            return int(o)
        if isinstance(o, np.floating):
            return float(o)
        if isinstance(o, np.ndarray):
            return o.tolist()
        return str(o)

    out_json.write_text(
        json.dumps(report, ensure_ascii=False, indent=2, default=_json_default),
        encoding="utf-8",
    )
    print(f"详细结果已写入 {out_json}")
    return 0 if n_pass == len(checks) else 1


if __name__ == "__main__":
    raise SystemExit(main())
