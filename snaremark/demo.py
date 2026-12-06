"""一键端到端对照：生成三种小样 -> 分别检测/导出 -> 真值评估 -> 查询校验 -> 汇总 HTML。"""
from __future__ import annotations

import json
from pathlib import Path

from .detect import DetectParams
from .evaluate import evaluate
from .pipeline import analyze, write_run
from .query import query_manifest
from .report import build_view, write_html
from .synthesize import TAKE_SPECS, generate_samples

# 每个小样选一个能体现关键考点的查询窗（秒，全片坐标）
QUERY_WINDOWS = {
    "takeA_ghost_44k": (0.7, 3.0),        # 强击 + 中间轻击 + 踩镲
    "takeB_closepair_48k": (1.10, 1.45), # 相隔 90ms 的强弱两击
    "takeC_loudhat_44k": (2.40, 3.00),   # 近削波强镲 + 军鼓 + 弱击
}


def run_demo(workdir: str | Path = "demo_work") -> dict:
    wd = Path(workdir)
    wd.mkdir(parents=True, exist_ok=True)
    sample_dir = wd / "samples"
    generate_samples(sample_dir)

    takes_summary = []
    views = []
    for spec in TAKE_SPECS:
        sr = spec.sr
        wav = sample_dir / f"{spec.stem}.wav"
        pos_refs = [sample_dir / "refs" / f"snare_ref_{sr}_{t}.wav"
                    for t in ("a", "b", "c")]
        neg_ref = sample_dir / "refs" / f"hat_ref_{sr}.wav"

        params = DetectParams(
            threshold=spec.threshold, min_gap=spec.min_gap,
            start=spec.start, end=spec.end)
        result = analyze(wav, [str(p) for p in pos_refs], [str(neg_ref)], params)
        run_dir = wd / "runs" / spec.stem
        outputs = write_run(
            run_dir, result,
            compare_thresholds=(spec.compare_low, spec.compare_high))

        eval_res = evaluate(outputs.hits_csv,
                            sample_dir / f"{spec.stem}.truth.csv",
                            out_json=run_dir / "evaluation.json")
        qr = query_manifest(
            outputs.manifest, window=QUERY_WINDOWS[spec.stem],
            out_csv=run_dir / "query_result.csv")

        views.append(build_view(result, clip_prefix=f"runs/{spec.stem}/"))
        takes_summary.append({
            "stem": spec.stem,
            "wav": str(wav.relative_to(wd)),
            "run_dir": str(run_dir.relative_to(wd)),
            "threshold": spec.threshold, "min_gap": spec.min_gap,
            "counts": {
                "candidates": len(result.candidates),
                "accepted": len(result.accepted),
                "filtered": sum(1 for c in result.candidates
                                if c.decision == "filtered_threshold"),
                "suppressed_gap": sum(1 for c in result.candidates
                                      if c.decision == "suppressed_gap"),
                "review_tagged": sum(1 for c in result.candidates if c.tags),
                "clips": len(outputs.clips),
                "overlap_pairs": len(outputs.overlaps),
            },
            "evaluation": eval_res.to_dict(),
            "query_aligned": qr.aligned,
            "query_rows_in_window": len(qr.rows),
            "reference_tags": result.reference_tags,
            "compare": outputs.compare_summary,
            "report_html": str((run_dir / "report.html").relative_to(wd)),
        })

    compare_path = write_html(
        wd / "compare.html", views,
        title="snaremark 三种节奏 WAV 小样对照")
    summary = {
        "workdir": str(wd.resolve()),
        "compare_html": str(compare_path.resolve()),
        "samples_dir": str(sample_dir.resolve()),
        "takes": takes_summary,
    }
    (wd / "demo_summary.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    return summary


def print_demo_summary(summary: dict) -> None:
    print("=" * 72)
    print("snaremark 小样对照完成")
    print(f"样例目录: {summary['samples_dir']}")
    print(f"三轨对照报告: {summary['compare_html']}")
    for t in summary["takes"]:
        ev = t["evaluation"]
        print("-" * 72)
        print(f"[{t['stem']}] 阈值={t['threshold']} 最小间隔={t['min_gap']}s")
        print(f"  候选 {t['counts']['candidates']} | 接受 {t['counts']['accepted']} "
              f"| 阈值过滤 {t['counts']['filtered']} | 间隔抑制 "
              f"{t['counts']['suppressed_gap']} | 回听标签 {t['counts']['review_tagged']} "
              f"| 片段 {t['counts']['clips']} | 重叠对 {t['counts']['overlap_pairs']}")
        print(f"  真值军鼓召回 {ev['matched_snare']}/{ev['snare_truth']} "
              f"= {ev['recall']:.1%}；额外打点 {ev['extra_hits']}（镲泄漏 "
              f"{ev['hat_leak_hits']}）；查询边界对齐={t['query_aligned']}")
        if t["reference_tags"]:
            print(f"  参考告警: {t['reference_tags']}")
        if t["compare"]:
            c = t["compare"]
            print(f"  阈值对照 {c['low']}->{c['high']}: 通过 {c['pass_low']}->"
                  f"{c['pass_high']}，抬阈值过滤 {c['filtered_by_raise']} 个候选")
    print("=" * 72)
