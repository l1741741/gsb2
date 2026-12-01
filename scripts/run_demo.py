#!/usr/bin/env python3
"""端到端演示与验证：生成合成博物馆色卡照片，跑完整校正流程并断言。

用法：
    .venv/bin/python scripts/run_demo.py
    # 或
    python3 scripts/run_demo.py   # 需已安装 numpy、Pillow

验证项（对应任务要求 5）：
  1. 参考照校准：自动识别 2 块过曝(P16/P19)与 1 块反光(P07)并剔除；
     3 块保留色块(P05/P10/P17)不参与拟合，校正后 ΔE2000 很小；
  2. 曝光变化批片(0.66x)：复用参考参数后保留块误差明显上升，
     batch_summary 给出漂移标记；--exposure-normalize gray 可把误差拉回；
     对该批片重新校准同样得到高精度（参数可按批次复用/重建）；
  3. 局部高光批片：新的反光块 P08 被识别剔除，其余保留块仍准确；
  4. RGBA 透明 PNG：输出尺寸与 Alpha 通道逐字节保持；
  5. 样本不足(仅 3 块)时 CLI 以退出码 2 停止，不生成 calibration.json；
  6. 所有输出尺寸与输入一致；输入照片哈希不变（不改动原文件）；
  7. 校正前后对比片、逐块残差 CSV/JSON/条形图、超范围图/掩码均产出。
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

DEMO = ROOT / "demo"
IMG = DEMO / "images"
CH = DEMO / "charts"
OUT = DEMO / "output"

CHECKS: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = "") -> bool:
    CHECKS.append((name, bool(ok), detail))
    mark = "PASS" if ok else "FAIL"
    print(f"  [{mark}] {name}" + (f" — {detail}" if detail else ""))
    return bool(ok)


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run_cli(*args: str) -> subprocess.CompletedProcess:
    env = os.environ.copy()
    env["PYTHONPATH"] = str(ROOT) + os.pathsep + env.get("PYTHONPATH", "")
    return subprocess.run(
        [sys.executable, "-m", "colorcal.cli", *args],
        cwd=str(ROOT), env=env, text=True, capture_output=True, timeout=600)


def load_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def main() -> int:
    print("=" * 78)
    print("colorcal 合成数据生成")
    print("=" * 78)
    from colorcal.synth import write_demo_dataset
    ds = write_demo_dataset(DEMO)
    for key, p in ds.images.items():
        print(f"  照片 {key:10s} -> {p.relative_to(ROOT)}  ({p.stat().st_size//1024} KB)")
    for key, p in ds.charts.items():
        print(f"  色表 {key:10s} -> {p.relative_to(ROOT)}")

    print("\n" + "=" * 78)
    print("步骤 1：参考照校准（calibrate）")
    print("=" * 78)
    cal_dir = OUT / "ref_cal"
    proc = run_cli("calibrate", "--chart", str(CH / "chart_ref.csv"),
                   "--image", str(IMG / "photo_ref.png"),
                   "--outdir", str(cal_dir))
    print(proc.stdout.strip())
    if proc.returncode != 0:
        print("STDERR:\n", proc.stderr)
        return 1
    check("calibrate 退出码 0", proc.returncode == 0)

    cal = load_json(cal_dir / "calibration.json")
    qrep = load_json(cal_dir / "quality_report.json")
    srep = load_json(cal_dir / "calibrate_summary.json")
    qby = {p["patch_id"]: p for p in qrep["patches"]}

    check("calibration.json 已生成且 schema 正确",
          cal.get("schema") == "colorcal.calibration/v1")
    check("拟合块数 = 18（24 - 3 不可用 - 3 保留）",
          srep["counts"]["fit"] == 18, f"实际 {srep['counts']['fit']}")
    check("保留块数 = 3", srep["counts"]["holdout"] == 3,
          f"实际 {srep['counts']['holdout']}")
    check("不可用块数 = 3", srep["counts"]["excluded"] == 3,
          f"实际 {srep['counts']['excluded']}")

    for pid in ("P16", "P19"):
        q = qby[pid]
        check(f"{pid} 判定不可用且原因为 overexposed_clipped",
              (not q["usable"]) and "overexposed_clipped" in q["reasons"],
              "; ".join(q["reason_texts"])[:160])
    q7 = qby["P07"]
    check("P07 判定不可用且原因为 specular_highlight",
          (not q7["usable"]) and "specular_highlight" in q7["reasons"],
          "; ".join(q7["reason_texts"])[:160])

    hm = srep["holdout_metrics"]
    fm = srep["fit_metrics"]
    print(f"  拟合块指标: {fm}")
    print(f"  保留块指标: {hm}")
    check("参考照保留块 ΔE2000 均值 < 1.5（未参与拟合仍准确）",
          hm["de2000_mean"] is not None and hm["de2000_mean"] < 1.5,
          f"mean={hm['de2000_mean']} max={hm['de2000_max']}")
    check("参考照保留块 ΔE2000 最大 < 3.0",
          hm["de2000_max"] is not None and hm["de2000_max"] < 3.0,
          f"max={hm['de2000_max']}")
    check("拟合块 RGB RMSE < 3.0/255",
          fm["rgb_rmse"] is not None and fm["rgb_rmse"] < 3.0,
          f"rmse={fm['rgb_rmse']}")

    required_artifacts = [
        "calibration.json", "quality_report.json", "patch_report.csv",
        "patch_report.json", "calibrate_summary.json", "gamut_report.json",
        "corrected.png", "compare.png", "chart_overlay.png", "gamut.png",
        "gamut_mask.png", "patch_contact.png", "residual_bars.png",
    ]
    for name in required_artifacts:
        check(f"产物存在: {name}", (cal_dir / name).exists())

    from PIL import Image
    with Image.open(cal_dir / "corrected.png") as im:
        check("校正图保持原尺寸 1400x1000", im.size == (1400, 1000), f"{im.size} mode={im.mode}")
        check("参考照为 RGB 输出（无 alpha 输入）", im.mode == "RGB", im.mode)
    g = srep["gamut"]
    print(f"  超范围统计(参考校准): {g['out_of_range_pixels']} px "
          f"({g['out_of_range_fraction']:.3%})；理想仿射恢复下可为 0")
    check("超范围统计含判定规则说明", "可表示范围" in g["rule"])
    check("参考校准产出 gamut.png 与 gamut_mask.png",
          (cal_dir / "gamut.png").exists() and (cal_dir / "gamut_mask.png").exists())

    print("\n" + "=" * 78)
    print("步骤 2：批次照片 —— 曝光变化（严格复用参数，揭示漂移）")
    print("=" * 78)
    exp_dir = OUT / "batch_exposure"
    proc = run_cli("apply", "--calibration", str(cal_dir / "calibration.json"),
                   "--chart", str(CH / "chart_exposure.json"),
                   "--image", str(IMG / "photo_exposure.png"),
                   "--outdir", str(exp_dir))
    print(proc.stdout.strip())
    if proc.returncode != 0:
        print("STDERR:\n", proc.stderr)
        return 1
    exp_sum = load_json(exp_dir / "batch_summary.json")["images"][0]
    print(f"  曝光批 summary: holdout_de={exp_sum['holdout_de2000_mean']} "
          f"drift={exp_sum['holdout_de_drift_vs_calib']} status={exp_sum['status']}")
    base_de = cal["baseline_metrics"]["holdout"]["de2000_mean"]
    check("曝光变化后保留块误差显著上升（> 基线 +5 ΔE）",
          exp_sum["holdout_de2000_mean"] - base_de > 5.0,
          f"batch={exp_sum['holdout_de2000_mean']} base={base_de}")
    check("batch_summary 给出 drift 状态标记",
          exp_sum["status"] == "drift_or_quality", exp_sum["status"])
    check("batch_summary.csv 存在", (exp_dir / "batch_summary.csv").exists())

    print("\n" + "=" * 78)
    print("步骤 3：曝光批次 + 中性灰块自动曝光对齐（--exposure-normalize gray）")
    print("=" * 78)
    expn_dir = OUT / "batch_exposure_norm"
    proc = run_cli("apply", "--calibration", str(cal_dir / "calibration.json"),
                   "--chart", str(CH / "chart_exposure.json"),
                   "--image", str(IMG / "photo_exposure.png"),
                   "--outdir", str(expn_dir), "--exposure-normalize", "gray")
    print(proc.stdout.strip())
    if proc.returncode != 0:
        print("STDERR:\n", proc.stderr)
        return 1
    expn_sum = load_json(expn_dir / "batch_summary.json")["images"][0]
    print(f"  对齐后: holdout_de={expn_sum['holdout_de2000_mean']} "
          f"gain={expn_sum['exposure_drift_gain']} scale={expn_sum['input_scale']} "
          f"status={expn_sum['status']}")
    check("灰块估计出的曝光漂移增益接近 0.66",
          expn_sum["exposure_drift_gain"] is not None
          and 0.55 < expn_sum["exposure_drift_gain"] < 0.78,
          f"g={expn_sum['exposure_drift_gain']}")
    check("曝光对齐后保留块误差明显低于未对齐",
          expn_sum["holdout_de2000_mean"] < exp_sum["holdout_de2000_mean"] * 0.6,
          f"norm={expn_sum['holdout_de2000_mean']} raw={exp_sum['holdout_de2000_mean']}")
    check("曝光对齐后保留块 ΔE2000 均值 < 4.0",
          expn_sum["holdout_de2000_mean"] < 4.0,
          f"mean={expn_sum['holdout_de2000_mean']}")
    check("曝光对齐放大高光后超范围图确实标出溢出像素",
          expn_sum["gamut_pixels"] > 0,
          f"gamut={expn_sum['gamut_pixels']} px")
    check("曝光对齐批 gamut 叠加图与掩码已产出",
          (expn_dir / "photo_exposure.gamut.png").exists()
          and (expn_dir / "photo_exposure.gamut_mask.png").exists())

    print("\n" + "=" * 78)
    print("步骤 4：对曝光批次重新校准（参数可按批次重建）")
    print("=" * 78)
    cal_exp_dir = OUT / "ref_cal_exposure"
    proc = run_cli("calibrate", "--chart", str(CH / "chart_exposure.json"),
                   "--image", str(IMG / "photo_exposure.png"),
                   "--outdir", str(cal_exp_dir))
    print(proc.stdout.strip())
    if proc.returncode != 0:
        print("STDERR:\n", proc.stderr)
        return 1
    esum = load_json(cal_exp_dir / "calibrate_summary.json")
    print(f"  曝光批校准: counts={esum['counts']} holdout={esum['holdout_metrics']}")
    check("曝光批校准拟合块数 = 21（该照无色块损坏）",
          esum["counts"]["fit"] == 21, f"实际 {esum['counts']['fit']}")
    check("曝光批重新校准后保留块 ΔE2000 均值 < 1.5",
          esum["holdout_metrics"]["de2000_mean"] < 1.5,
          f"mean={esum['holdout_metrics']['de2000_mean']}")

    print("\n" + "=" * 78)
    print("步骤 5：局部高光批次（新反光块 P08 被识别）")
    print("=" * 78)
    hl_dir = OUT / "batch_highlight"
    proc = run_cli("apply", "--calibration", str(cal_dir / "calibration.json"),
                   "--chart", str(CH / "chart_highlight.json"),
                   "--image", str(IMG / "photo_highlight.png"),
                   "--outdir", str(hl_dir))
    print(proc.stdout.strip())
    if proc.returncode != 0:
        print("STDERR:\n", proc.stderr)
        return 1
    hl_report = load_json(hl_dir / "photo_highlight.patch_report.json")
    hl_by = {p["patch_id"]: p for p in hl_report["patches"]}
    p8 = hl_by["P08"]
    check("高光批 P08 被判定不可用且含 specular_highlight",
          (not p8["usable"]) and "specular_highlight" in p8["reasons"],
          "; ".join(p8["reason_texts"])[:160])
    hl_row = load_json(hl_dir / "batch_summary.json")["images"][0]
    print(f"  高光批 holdout: {hl_row['holdout_de2000_mean']} "
          f"max={hl_row['holdout_de2000_max']} status={hl_row['status']}")
    check("高光批保留块 ΔE2000 均值 < 2.5（同参数跨照片复用）",
          hl_row["holdout_de2000_mean"] < 2.5,
          f"mean={hl_row['holdout_de2000_mean']}")
    for name in ("photo_highlight.corrected.png", "photo_highlight.compare.png",
                 "photo_highlight.gamut.png", "photo_highlight.patch_report.csv",
                 "batch_summary.csv"):
        check(f"高光批产物存在: {name}", (hl_dir / name).exists())
    with Image.open(hl_dir / "photo_highlight.corrected.png") as im:
        check("高光批校正图保持 1400x1000", im.size == (1400, 1000), f"{im.size}")

    print("\n" + "=" * 78)
    print("步骤 5b：色块表目录模式 —— 一批照片各用各的坐标表，一次汇总")
    print("=" * 78)
    import shutil
    batch_chart_dir = CH / "batch_dir"
    batch_chart_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy(ds.charts["exposure"], batch_chart_dir / "photo_exposure.json")
    shutil.copy(ds.charts["highlight"], batch_chart_dir / "photo_highlight.json")
    mixed_dir = OUT / "batch_dir_mixed"
    proc = run_cli("apply", "--calibration", str(cal_dir / "calibration.json"),
                   "--chart", str(batch_chart_dir),
                   "--image", str(IMG / "photo_exposure.png"),
                   str(IMG / "photo_highlight.png"),
                   "--outdir", str(mixed_dir))
    print(proc.stdout.strip())
    if proc.returncode != 0:
        print("STDERR:\n", proc.stderr)
        return 1
    mixed = load_json(mixed_dir / "batch_summary.json")["images"]
    check("目录模式 batch_summary 含 2 张照片", len(mixed) == 2, f"n={len(mixed)}")
    ids = {r["image"]: r["chart_id"] for r in mixed}
    check("每张照片匹配到各自坐标的色块表",
          ids.get("photo_exposure.png") == "museum-card-24-exposure"
          and ids.get("photo_highlight.png") == "museum-card-24-highlight",
          str(ids))
    check("目录模式两张校正图均产出",
          (mixed_dir / "photo_exposure.corrected.png").exists()
          and (mixed_dir / "photo_highlight.corrected.png").exists())
    check("目录模式汇总 CSV 含两行数据",
          (mixed_dir / "batch_summary.csv").read_text(encoding="utf-8-sig")
          .count("photo_") >= 2)

    print("\n" + "=" * 78)
    print("步骤 6：RGBA 透明 PNG —— 尺寸与 Alpha 逐字节保持")
    print("=" * 78)
    alpha_dir = OUT / "batch_alpha"
    proc = run_cli("apply", "--calibration", str(cal_dir / "calibration.json"),
                   "--chart", str(CH / "chart_alpha.json"),
                   "--image", str(IMG / "photo_alpha.png"),
                   "--outdir", str(alpha_dir))
    print(proc.stdout.strip())
    if proc.returncode != 0:
        print("STDERR:\n", proc.stderr)
        return 1
    import numpy as np
    src = np.array(Image.open(IMG / "photo_alpha.png"))
    dst_im = Image.open(alpha_dir / "photo_alpha.corrected.png")
    dst = np.array(dst_im)
    check("RGBA 输出模式仍为 RGBA", dst_im.mode == "RGBA", dst_im.mode)
    check("Alpha 通道逐字节一致",
          src.shape == dst.shape and np.array_equal(src[:, :, 3], dst[:, :, 3]),
          f"src={src.shape} dst={dst.shape}")
    check("RGBA 图尺寸保持 720x540", dst_im.size == (720, 540), f"{dst_im.size}")
    check("Alpha 并非全不透明（确有透明区域）",
          int(src[:, :, 3].min()) == 0 and int(src[:, :, 3].max()) == 255,
          f"alpha min={int(src[:, :,3].min())} max={int(src[:, :,3].max())}")

    print("\n" + "=" * 78)
    print("步骤 7：样本不足必须停止（3 块 < 最小 6 块）")
    print("=" * 78)
    few_dir = OUT / "too_few"
    proc = run_cli("calibrate", "--chart", str(CH / "chart_too_few.json"),
                   "--image", str(IMG / "photo_ref.png"),
                   "--outdir", str(few_dir))
    print(proc.stdout.strip())
    print(proc.stderr.strip())
    check("样本不足时退出码 = 2", proc.returncode == 2, f"rc={proc.returncode}")
    check("不生成 calibration.json（不凭空补色）",
          not (few_dir / "calibration.json").exists())
    check("写出 calibration_failed.json 说明原因",
          (few_dir / "calibration_failed.json").exists())
    check("仍写出 quality_report.json 供排查",
          (few_dir / "quality_report.json").exists())

    print("\n" + "=" * 78)
    print("步骤 8：输入文件未被修改 + conventions 命令")
    print("=" * 78)
    for key, p in ds.images.items():
        now = sha256(p)
        check(f"输入照片哈希不变: {p.name}", now == ds.hashes[key])
    proc = run_cli("conventions")
    check("conventions 子命令正常输出约定",
          proc.returncode == 0 and "alpha" in proc.stdout.lower())

    print("\n" + "=" * 78)
    print("产物清单（demo/output）")
    print("=" * 78)
    for p in sorted(OUT.rglob("*")):
        if p.is_file():
            print(f"  {p.relative_to(ROOT)}  ({p.stat().st_size//1024} KB)")

    print("\n" + "=" * 78)
    n_fail = sum(1 for _, ok, _ in CHECKS if not ok)
    print(f"验证合计 {len(CHECKS)} 项，失败 {n_fail} 项")
    if n_fail == 0:
        print("DEMO_VERIFY_OK：全部断言通过。")
        return 0
    print("DEMO_VERIFY_FAILED：存在失败项，见上方 [FAIL]。")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
