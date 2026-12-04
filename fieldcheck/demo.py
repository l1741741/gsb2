"""一键演示：生成已知小样 → 取样/预览 → 多区间报告 → 导出检查片 → 自检。

同时在工作目录写出 WALKTHROUGH.md，记录可复现的命令、观测结论与产物路径，
相当于需求第 5 条要求的“走一遍流程”的可执行脚本化版本。
"""

from __future__ import annotations

import json
import os
from typing import Any, Callable

from .exporter import export_clip
from .intervals import IntervalSpec
from .pipeline import process_interval
from .probe import probe_video
from .report import build_report, print_report_summary, write_report_files
from .samplegen import generate_samples

LogFn = Callable[..., None]


def _spec_from_manifest(item: dict[str, Any], idx: int) -> IntervalSpec:
    return IntervalSpec.from_dict(item, idx)


def run_demo(workdir: str = "demo-work", log: LogFn = print) -> int:
    workdir = os.path.abspath(workdir)
    samples_dir = os.path.join(workdir, "samples")
    out_dir = os.path.join(workdir, "out")
    os.makedirs(workdir, exist_ok=True)

    log("=" * 72)
    log("步骤 0/4：生成已知场序小样（运动方块 + 静止条带 + 混合多段片）")
    log("=" * 72)
    manifest = generate_samples(samples_dir, log=log)
    p_tff = os.path.join(samples_dir, "known_tff.mp4")
    p_bff = os.path.join(samples_dir, "known_bff.mp4")
    p_static = os.path.join(samples_dir, "static_stripes.mp4")
    p_mixed = os.path.join(samples_dir, "mixed_order.mp4")

    log("\n" + "=" * 72)
    log("步骤 1/4：取样并生成两种候选逐场预览 + 逐步对照页")
    log("=" * 72)
    info_tff = probe_video(p_tff)
    info_bff = probe_video(p_bff)
    info_static = probe_video(p_static)

    r_tff = process_interval(
        info_tff, IntervalSpec.from_text("0.5-3.5", 1, spec_id="move_tff"),
        out_dir, want_previews=True, log=log)
    r_bff = process_interval(
        info_bff, IntervalSpec.from_text("0.5-3.5", 1, spec_id="move_bff"),
        out_dir, want_previews=True, log=log)
    r_static = process_interval(
        info_static, IntervalSpec.from_text("0.5-3.0", 1, spec_id="static_only"),
        out_dir, want_previews=False, log=log)

    log("\n" + "=" * 72)
    log("步骤 2/4：同一文件 mixed_order.mp4 的 5 个区间汇总报告")
    log("=" * 72)
    info_mixed = probe_video(p_mixed)
    suggested = manifest["files"]["mixed_order.mp4"]["suggested_intervals"]
    specs = [_spec_from_manifest(item, i + 1) for i, item in enumerate(suggested)]
    mixed_results = [process_interval(info_mixed, sp, out_dir, want_previews=False, log=log)
                     for sp in specs]
    report = build_report(info_mixed, mixed_results)
    report_json, report_md = write_report_files(report, out_dir, info_mixed)
    print_report_summary(report, log=log)

    log("\n" + "=" * 72)
    log("步骤 3/4：人工按核对结论导出逐行检查片（含一个故意选错的对照片）")
    log("=" * 72)
    exp_tff = export_clip(
        info_tff, IntervalSpec.from_text("0.5-3.5", 1, spec_id="move_tff"),
        "tff", out_dir, log=log)
    exp_bff = export_clip(
        info_bff, IntervalSpec.from_text("0.5-3.5", 1, spec_id="move_bff"),
        "bff", out_dir, log=log)
    exp_wrong = export_clip(
        info_tff, IntervalSpec.from_text("0.5-3.5", 1, spec_id="move_tff"),
        "bff", out_dir, log=log)  # 故意按 BFF 导出 TFF 素材，供肉眼看“前进又退回”

    log("\n" + "=" * 72)
    log("步骤 4/4：对照已知 ground truth 自检")
    log("=" * 72)
    checks: list[tuple[str, bool, str]] = []

    def order_of(res: dict[str, Any]) -> str | None:
        an = res.get("analysis")
        return an.get("recommended_order") if an else None

    def cat_of(res: dict[str, Any]) -> str | None:
        an = res.get("analysis")
        return an.get("category") if an else None

    checks.append(("known_tff.mp4 应判 recommend_tff",
                  order_of(r_tff) == "tff",
                  f"实际={order_of(r_tff)} / {cat_of(r_tff)}"))
    checks.append(("known_bff.mp4 应判 recommend_bff",
                  order_of(r_bff) == "bff",
                  f"实际={order_of(r_bff)} / {cat_of(r_bff)}"))
    checks.append(("static_stripes.mp4 应判 static",
                  cat_of(r_static) == "static",
                  f"实际={cat_of(r_static)}"))

    by_id = {r["id"]: r for r in mixed_results}
    checks.append(("mixed/part_tff 区间应判 tff",
                  order_of(by_id.get("part_tff", {})) == "tff",
                  f"实际={order_of(by_id.get('part_tff', {}))}"))
    checks.append(("mixed/part_bff 区间应判 bff",
                  order_of(by_id.get("part_bff", {})) == "bff",
                  f"实际={order_of(by_id.get('part_bff', {}))}"))
    checks.append(("mixed/across_cut 应单列 scene_cut",
                  cat_of(by_id.get("across_cut", {})) == "scene_cut",
                  f"实际={cat_of(by_id.get('across_cut', {}))}"))
    oor = by_id.get("tail_beyond_eof", {})
    checks.append(("tail_beyond_eof 应明确 out_of_range",
                  oor.get("resolved", {}).get("status") == "out_of_range",
                  f"实际={oor.get('resolved', {}).get('status')}"))
    empty = by_id.get("empty", {})
    checks.append(("empty 区间应明确 empty",
                  empty.get("resolved", {}).get("status") == "empty",
                  f"实际={empty.get('resolved', {}).get('status')}"))
    disagree_ids = {(d["interval_a"], d["interval_b"]) for d in report["summary"]["disagreements"]}
    checks.append(("报告应定位 part_tff↔part_bff 意见不一致",
                  ("part_tff", "part_bff") in disagree_ids or ("part_bff", "part_tff") in disagree_ids,
                  f"disagreements={sorted(disagree_ids)}"))
    checks.append(("TFF 导出片应为 150 个逐场帧/时长 3.0s",
                  exp_tff["timeline"]["output_field_frames"] == 150
                  and abs(exp_tff["timeline"]["output_duration_sec"] - 3.0) < 1e-6,
                  f"frames={exp_tff['timeline']['output_field_frames']} "
                  f"dur={exp_tff['timeline']['output_duration_sec']}"))

    all_ok = True
    for name, ok, detail in checks:
        mark = "✅" if ok else "❌"
        if not ok:
            all_ok = False
        log(f"  {mark} {name}（{detail}）")

    walkthrough = _render_walkthrough(
        workdir=workdir, samples_dir=samples_dir, out_dir=out_dir,
        manifest=manifest, report_md=report_md, report_json=report_json,
        r_tff=r_tff, r_bff=r_bff, r_static=r_static,
        mixed_results=mixed_results, report=report,
        exp_tff=exp_tff, exp_bff=exp_bff, exp_wrong=exp_wrong,
        checks=checks, all_ok=all_ok)
    wt_path = os.path.join(workdir, "WALKTHROUGH.md")
    with open(wt_path, "w", encoding="utf-8") as fh:
        fh.write(walkthrough)
    log(f"\n走查文档：{wt_path}")
    log(f"汇总报告：{report_md}")
    log(f"对照页示例：{os.path.join(r_tff['dir'], 'compare.html')}")
    log("\n" + ("🎉 全部自检通过：工具正确恢复了两种已知场序，并正确处理静止/切换/越界/空区间。"
                if all_ok else "⚠️ 部分自检未通过，请查看上面的 ❌ 与 WALKTHROUGH.md。"))
    return 0 if all_ok else 4


def _rel(path: str, base: str) -> str:
    try:
        return os.path.relpath(path, base)
    except ValueError:
        return path


def _render_walkthrough(*, workdir: str, samples_dir: str, out_dir: str,
                        manifest: dict[str, Any], report_md: str, report_json: str,
                        r_tff: dict, r_bff: dict, r_static: dict,
                        mixed_results: list[dict], report: dict,
                        exp_tff: dict, exp_bff: dict, exp_wrong: dict,
                        checks: list[tuple[str, bool, str]], all_ok: bool) -> str:
    L: list[str] = []
    L.append("# fieldcheck 端到端走查记录（自动生成）")
    L.append("")
    L.append(f"- 工作目录：`{workdir}`")
    L.append(f"- 小样目录：`{_rel(samples_dir, workdir)}`")
    L.append(f"- 产物目录：`{_rel(out_dir, workdir)}`")
    L.append(f"- 自检结果：{'全部通过 ✅' if all_ok else '存在失败 ❌'}")
    L.append("")
    L.append("## 0. 小样的已知 ground truth")
    L.append("")
    L.append("| 文件 | 构造的真实场序 | 依据 |")
    L.append("| --- | --- | --- |")
    for name, meta in manifest["files"].items():
        if isinstance(meta, dict) and "ground_truth" in meta:
            L.append(f"| `samples/{name}` | `{meta['ground_truth']}` | {meta.get('description','')} |")
    L.append("")
    L.append("> 构造细节见 `samples/sample-manifest.json`："
             "TFF 文件的偶数行（顶场）取自较早的 50fps 时刻 P_{2n}；"
             "BFF 文件相反。场序真相来自像素来源，与编码器标记无关。")
    L.append("")
    L.append("## 1. 取样 + 逐场预览（需求 1）")
    L.append("")
    L.append("```sh")
    L.append("# 对已知 TFF 小样取 0.5–3.5s 一段完整源帧，生成两种候选的逐场预览")
    L.append("python3 -m fieldcheck sample samples/known_tff.mp4 --interval 0.5-3.5 \\")
    L.append("  --out out")
    L.append("# 同样处理已知 BFF 小样")
    L.append("python3 -m fieldcheck sample samples/known_bff.mp4 --interval 0.5-3.5 \\")
    L.append("  --out out")
    L.append("```")
    L.append("")
    L.append("打开（浏览器直接打开本地文件，无需联网）：")
    L.append(f"- TFF 对照页：`{_rel(os.path.join(r_tff['dir'], 'compare.html'), workdir)}`")
    L.append(f"- TFF 候选 TFF 画廊：`{_rel(os.path.join(r_tff['dir'], 'candidate_tff', 'index.html'), workdir)}`")
    L.append(f"- TFF 候选 BFF 画廊：`{_rel(os.path.join(r_tff['dir'], 'candidate_bff', 'index.html'), workdir)}`")
    L.append(f"- BFF 对照页：`{_rel(os.path.join(r_bff['dir'], 'compare.html'), workdir)}`")
    L.append("")
    L.append("每张预览图都烧录了 `SRC FRAME 0000xx TOP/BOTTOM T=x.xxxS`，"
             "并在同目录 `manifest.json` 记录请求边界、有效帧范围、实际帧数与时间戳核对。")
    L.append("")
    L.append("## 2. 两种候选逐步对照与运动推荐（需求 2）")
    L.append("")
    L.append("```sh")
    L.append("python3 -m fieldcheck analyze samples/known_tff.mp4 --interval 0.5-3.5 --out out --json")
    L.append("python3 -m fieldcheck analyze samples/static_stripes.mp4 --interval 0.5-3.0 --out out")
    L.append("```")
    L.append("")
    L.append("观测结论：")
    L.append("")
    L.append("| 片段 | 分类 | 推荐 | 置信 | 关键分数 |")
    L.append("| --- | --- | --- | --- | --- |")

    def score_cell(res: dict) -> str:
        an = res.get("analysis") or {}
        sc = an.get("scores", {})
        if "mad_a_within_frame_median" in sc:
            return (f"C(TFF跨)={sc.get('mad_c_b_to_next_top_median_tff_cross')}, "
                    f"D(BFF跨)={sc.get('mad_d_t_to_next_bottom_median_bff_cross')}, "
                    f"反向率 T={sc.get('reversal_rate_tff_candidate')}/"
                    f"B={sc.get('reversal_rate_bff_candidate')}")
        return "—"

    for res in (r_tff, r_bff, r_static):
        an = res.get("analysis") or {}
        L.append(f"| `{res['id']}` | {an.get('category_label_zh','—')} | "
                 f"`{an.get('recommended_order') or '—'}` | {an.get('confidence') or '—'} | "
                 f"{score_cell(res)} |")
    L.append("")
    L.append("在 `compare.html` 里用 ←/→ 或播放按钮逐步对照：错误候选会让方块位移正负交替，"
             "即修复师描述的“前进一下又退回来”。")
    L.append("")
    L.append("## 3. 同一文件多个区间与不一致定位（需求 4）")
    L.append("")
    L.append("`samples/mixed_order.mp4` 前 4 秒是 TFF 构造的 A 场景，"
             "后 4 秒是 BFF 构造的 B 场景，中间是硬切换；另设越界与空区间。"
             "`samples/sample-manifest.json` 里记录了建议区间（suggested_intervals），"
             "可照抄为下面的 `intervals.json`：")
    L.append("")
    L.append("```sh")
    L.append("cat > intervals.json <<'JSON'")
    L.append(json.dumps({"intervals": [
        {"id": "part_tff", "start": 0.5, "end": 3.5},
        {"id": "part_bff", "start": 4.5, "end": 7.5},
        {"id": "across_cut", "start": 3.5, "end": 4.5},
        {"id": "tail_beyond_eof", "start": 9.0, "end": 10.0},
        {"id": "empty", "start": 1.0, "end": 1.0},
    ]}, ensure_ascii=False, indent=2))
    L.append("JSON")
    L.append("python3 -m fieldcheck report samples/mixed_order.mp4 --spec-file intervals.json --out out")
    L.append("```")
    L.append("")
    L.append(f"报告：`{_rel(report_md, workdir)}`（结构化：`{_rel(report_json, workdir)}`）")
    L.append("")
    L.append("各区间结果：")
    L.append("")
    L.append("| 区间 | 边界状态 | 分类 | 推荐 |")
    L.append("| --- | --- | --- | --- |")
    for res in mixed_results:
        ri = res.get("resolved", {})
        an = res.get("analysis")
        L.append(f"| `{res['id']}` | {ri.get('status')} | "
                 f"{(an or {}).get('category_label_zh','—')} | "
                 f"`{(an or {}).get('recommended_order') or '—'}` |")
    L.append("")
    if report["summary"]["disagreements"]:
        L.append("**定位到的不一致区间：**")
        for d in report["summary"]["disagreements"]:
            L.append(f"- `{d['interval_a']}`={d['order_a'].upper()}  vs  "
                     f"`{d['interval_b']}`={d['order_b'].upper()} —— {d['detail']}")
        L.append("")
    L.append("容器/码流的 `field_order` 标记在报告里仅作记录，"
             "所有结论都来自各区间自身的画面运动；片头标签不能给整片强行指定同一场序。")
    L.append("")
    L.append("## 4. 人工选定场序导出逐行检查片（需求 3）")
    L.append("")
    L.append("```sh")
    L.append("# 核对后按 ground truth / 人工判断选择顺序导出（2x 帧率、时长不变、烧录源帧标签）")
    L.append("python3 -m fieldcheck export samples/known_tff.mp4 --interval 0.5-3.5 \\")
    L.append("  --order tff --id move_tff --out out")
    L.append("python3 -m fieldcheck export samples/known_bff.mp4 --interval 0.5-3.5 \\")
    L.append("  --order bff --id move_bff --out out")
    L.append("# 对照：把 TFF 素材故意按 BFF 导出，可直接看到回退抖动")
    L.append("python3 -m fieldcheck export samples/known_tff.mp4 --interval 0.5-3.5 \\")
    L.append("  --order bff --id move_tff --out out")
    L.append("```")
    L.append("")
    L.append("导出产物与侧车记录（含取样边界、实际可用帧数、输出帧数、时长核对、sha256）：")
    L.append("")
    for rec, label in ((exp_tff, "正确 TFF 检查片"), (exp_bff, "正确 BFF 检查片"),
                       (exp_wrong, "故意错序 BFF 对照片")):
        L.append(f"- {label}：`{_rel(rec['output_file'], workdir)}`")
        L.append(f"  - 侧车：`{_rel(rec['output_file'] + '.fieldcheck.json', workdir)}`")
        tl = rec["timeline"]
        L.append(f"  - 源帧 {tl['source_frames_used']} → 逐场帧 {tl['output_field_frames']}，"
                 f"输出 {tl['output_fps']:g}fps，时长 {tl['output_duration_sec']:.3f}s "
                 f"（源段 {tl['source_segment_duration_sec']:.3f}s，"
                 f"时间轴保持={tl['timeline_length_preserved']}）")
    L.append("")
    L.append("## 5. 自检结果（需求 5 的验收）")
    L.append("")
    L.append("| 检查项 | 结果 | 观测 |")
    L.append("| --- | --- | --- |")
    for name, ok, detail in checks:
        L.append(f"| {name} | {'✅' if ok else '❌'} | {detail} |")
    L.append("")
    L.append("## 6. 复现入口")
    L.append("")
    L.append("```sh")
    L.append("# 在仓库根目录执行（需要 PATH 中有 ffmpeg/ffprobe；Python 3.10+，无第三方依赖）")
    L.append("bash examples/demo.sh                 # 等价于 python3 -m fieldcheck demo")
    L.append("python3 -m fieldcheck --help")
    L.append("python3 -m unittest discover -s tests  # 纯逻辑单元测试")
    L.append("```")
    L.append("")
    return "\n".join(L)
