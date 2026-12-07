"""命令行入口：合成作业运行与测试夹具生成。

用法：
    python -m micro_synth.cli run job.json --out-dir out/run1
    python -m micro_synth.cli make-fixtures fixtures/generated

作业 JSON 结构（位移表，位移单位为相对首图的原图像素）：
    {
      "name": "demo",
      "threshold": 20,
      "policy": "downweight",
      "profiles": [{"name": "r4", "axis": "row", "index": 4}],
      "images": [
        {"path": "a.png", "dx": 0.0, "dy": 0.0,
         "roi": {"r0": 0, "r1": 12, "c0": 0, "c1": 16}},
        ...
      ]
    }
ROI 可省略（默认整帧）。路径相对作业文件所在目录解析。
"""

from __future__ import annotations

import argparse
import json
import os
from typing import List

from . import pngio, report, synthesis


def _resolve_path(base_dir: str, path: str) -> str:
    return path if os.path.isabs(path) else os.path.normpath(os.path.join(base_dir, path))


def _load_job(job_path: str) -> tuple[dict, str]:
    with open(job_path, "r", encoding="utf-8") as fh:
        job = json.load(fh)
    if "images" not in job or not job["images"]:
        raise ValueError("作业文件缺少非空 images 列表")
    base_dir = os.path.dirname(os.path.abspath(job_path))
    for ent in job["images"]:
        ent["path"] = _resolve_path(base_dir, ent["path"])
    return job, base_dir


def run_job(job_path: str, out_dir: str) -> dict:
    """执行一次完整合成并导出全部产物，返回统计字典。"""
    job, _base_dir = _load_job(job_path)
    os.makedirs(out_dir, exist_ok=True)
    threshold = float(job.get("threshold", 20.0))
    policy = str(job.get("policy", "downweight"))

    records = synthesis.build_records(job, pngio.read_png)
    H, W = len(records[0].image), len(records[0].image[0])
    acc = synthesis.accumulate(records, H, W, threshold=threshold, policy=policy)
    composite = synthesis.fill_interpolation(acc)
    reference = synthesis.bilinear_upscale2x(records[0].image)

    stem = str(job.get("name", "composite"))
    pngio.write_gray_png(os.path.join(out_dir, f"{stem}_composite_2x.png"),
                         synthesis.round_u8(composite))
    pngio.write_gray_png(os.path.join(out_dir, f"{stem}_reference_bilinear_2x.png"),
                         synthesis.round_u8(reference))
    pngio.write_rgb_png(os.path.join(out_dir, f"{stem}_coverage.png"),
                        report.render_coverage(acc))

    report.write_support_csv(os.path.join(out_dir, f"{stem}_support_counts.csv"), acc)
    stats = report.build_usage_stats(records, acc, H, W,
                                     {"threshold": threshold, "policy": policy})
    report.write_stats_json(os.path.join(out_dir, f"{stem}_usage_stats.json"), stats)
    report.write_disagreement_report(
        os.path.join(out_dir, f"{stem}_disagreements.txt"), acc, stats)
    report.write_legend(os.path.join(out_dir, f"{stem}_coverage_legend.txt"))

    OH, OW = acc.out_h, acc.out_w
    profiles = job.get("profiles") or report.default_profiles(OH, OW)
    report.write_profiles(
        os.path.join(out_dir, f"{stem}_profiles.csv"),
        profiles, composite, reference, acc)

    direct = stats["coverage"]["direct_sampled_cells"]
    print(
        f"[run] {stem}: 输入 {len(records)} 张 {H}x{W} → 输出 {OH}x{OW}；"
        f"直接采样格 {direct}/{OH * OW}，存疑格 {len(acc.suspect_cells)}，"
        f"分歧事件 {len(acc.disagreements)}；产物目录 {out_dir}"
    )
    return stats


# --------------------------------------------------------------------- #
# 夹具生成
# --------------------------------------------------------------------- #

def make_fixtures(out_dir: str, height: int = 12, width: int = 16) -> List[str]:
    """生成三套合成夹具并落盘，返回作业文件路径列表。

    场景真值定义在 2H×2W 输出网格上（见 fixtures.builder 文档），
    夹具图通过对真值点采样得到，因此直接样本与真值严格相等，便于
    用已知细条位置逐格核对恢复与缺失标记。
    """
    from .fixtures import builder

    os.makedirs(out_dir, exist_ok=True)
    jobs = []
    for variant in ("full", "missing_v", "local_error"):
        job = builder.build_variant(variant, out_dir, height=height, width=width,
                                    writer=pngio.write_gray_png)
        job_path = os.path.join(out_dir, f"job_{variant}.json")
        with open(job_path, "w", encoding="utf-8") as fh:
            json.dump(job, fh, ensure_ascii=False, indent=2)
        jobs.append(job_path)
    truth_path = os.path.join(out_dir, "ground_truth_2x.png")
    truth, _H2, _W2 = builder.ground_truth_2x(height, width)
    pngio.write_gray_png(truth_path, truth)
    print(f"[make-fixtures] 三套作业 + 2x 真值图已写入 {out_dir}")
    return jobs


def main(argv: List[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="micro_synth",
        description="显微多帧半像素位移离线合成（两倍校样）",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_run = sub.add_parser("run", help="按作业 JSON 运行合成并导出全部产物")
    p_run.add_argument("job", help="作业 JSON（位移表）路径")
    p_run.add_argument("--out-dir", required=True, help="产物输出目录")

    p_fix = sub.add_parser("make-fixtures", help="生成合成测试夹具")
    p_fix.add_argument("out_dir", help="夹具输出目录")
    p_fix.add_argument("--height", type=int, default=12)
    p_fix.add_argument("--width", type=int, default=16)

    args = parser.parse_args(argv)
    if args.command == "run":
        run_job(args.job, args.out_dir)
    else:
        make_fixtures(args.out_dir, height=args.height, width=args.width)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
