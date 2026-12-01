"""audio_delivery 命令行入口。

子命令:
  plan          只读取清单 + 探测母版 + 选轨裁决, 写出 resolved_plan/plan_report
  build         完整构建: 裁决 -> 归一化 -> 拼接 -> 混流 -> 读回验证 -> 报告
  verify        对已产出的 MP4 单独做读回验证
  selftest      用自生成标识音跑端到端场景矩阵(顺序/切点/歧义/缺轨)
  make-fixtures 生成一套可直接试跑的演示夹具项目(含多份清单)

退出码: 0 成功; 2 清单/选轨裁决问题(需用户修改清单); 3 构建或验证失败; 1 其他。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Sequence

from . import __version__
from .build import build_project, plan_project
from .errors import DeliveryError, ManifestError, SelectionBlocked
from .fixtures import create_demo_project
from .manifest import load_manifest
from .report import write_json
from .selftest import format_report, run_selftest
from .verify import verify_output


def _print_plan_summary(plan) -> None:
    m = plan.manifest
    print(f"项目: {m.project}  清单: {m.path}")
    print(f"输出轨({len(m.tracks)}): " + ", ".join(
        f"{t.id}[{t.lang_key}/{t.purpose}" + ("*默认" if t.default else "") + "]"
        for t in m.tracks))
    for sp in plan.segments:
        seg = sp.segment
        print(f"\n片段 {seg.id}  ({seg.file})")
        for r in sp.resolutions:
            if r.stream_index is not None:
                src = (f"流#{r.stream_index}/音频序{r.audio_ordinal} "
                       f"lang={r.source_language or '无标签'} "
                       f"title={r.source_title or '—'}")
                extra = []
                if r.source_trim:
                    extra.append(f"trim_head={r.source_trim}s")
                if r.slot_offset:
                    extra.append(f"slot_offset={r.slot_offset}s")
                if r.notes:
                    extra.extend(r.notes)
                print(f"  - {r.track_id:16s} {r.status:11s} {r.mode:32s} {src}")
                for e in extra:
                    print(f"        · {e}")
            else:
                print(f"  - {r.track_id:16s} {r.status:11s} {r.mode:32s} "
                      f"无来源流(将补静音或阻断)")
                for n in r.notes:
                    print(f"        · {n}")
    if plan.issues:
        print("\n问题/提示:")
        for i in plan.issues:
            tag = "ERROR" if i.get("severity", "error") == "error" else "WARN "
            print(f"  [{tag}] [{i['code']}] {i.get('segment', '-')}/{i.get('track', '-')}: "
                  f"{i['message']}")


def _cmd_plan(args: argparse.Namespace) -> int:
    try:
        plan = plan_project(args.manifest)
    except ManifestError as e:
        print(f"清单错误: {e.message}", file=sys.stderr)
        return 2
    _print_plan_summary(plan)
    print(f"\n裁决结果已写入: {plan.manifest.report_dir / 'resolved_plan.json'}")
    print(f"人读报告:       {plan.manifest.report_dir / 'plan_report.md'}")
    if plan.blocking_issues:
        print(f"\n⚠ 存在 {len(plan.blocking_issues)} 个阻断问题, 请按上述 candidates "
              f"在 segments[].picks 中明确选择后重新 plan/build。", file=sys.stderr)
        return 2
    print("\n✓ 选轨裁决通过, 可以运行 build。")
    return 0


def _cmd_build(args: argparse.Namespace) -> int:
    try:
        result = build_project(args.manifest, log=print)
    except SelectionBlocked as e:
        print(f"\n⛔ 选轨裁决阻断:\n{e.message}", file=sys.stderr)
        print(f"\n详见报告: {load_manifest(args.manifest).report_dir / 'plan_report.md'}",
              file=sys.stderr)
        return 2
    except ManifestError as e:
        print(f"清单错误: {e.message}", file=sys.stderr)
        return 2
    except DeliveryError as e:
        print(f"\n✗ 构建失败 [{e.code}]: {e.message}", file=sys.stderr)
        return 3
    print("\n" + "=" * 72)
    print("交付完成:")
    print(f"  视频:       {result.video_out}")
    for t in result.manifest.tracks:
        print(f"  主轨 WAV:   {result.master_paths[t.id]}")
    print(f"  音轨标记:   {result.markers_path}")
    print(f"  来源表:     {result.source_csv}")
    print(f"  交付报告:   {result.report_md}")
    print(f"  读回验证:   {'PASS' if result.verification.ok else 'FAIL'}")
    return 0 if result.verification.ok else 3


def _cmd_verify(args: argparse.Namespace) -> int:
    m = load_manifest(args.manifest)
    video = Path(args.video) if args.video else m.video_out
    if not video.is_file():
        print(f"找不到待验证视频: {video}", file=sys.stderr)
        return 2
    total = None
    markers = m.out_dir / "markers" / "track_markers.json"
    if markers.is_file():
        try:
            total = json.loads(markers.read_text(encoding="utf-8")).get("total_sec")
        except json.JSONDecodeError:
            total = None
    res = verify_output(m, video, expected_total_sec=total)
    if args.json:
        print(json.dumps(res.to_dict(), ensure_ascii=False, indent=2))
    else:
        print(f"验证文件: {video}")
        for c in res.checks:
            print(f"  [{'PASS' if c.ok else 'FAIL'}] {c.name}: {c.detail}")
        print("\n结论:", "全部通过 ✅" if res.ok else "存在失败 ❌")
    if args.write:
        write_json(m.report_dir / "verification_cli.json", res.to_dict())
    return 0 if res.ok else 1


def _cmd_selftest(args: argparse.Namespace) -> int:
    report = run_selftest(args.workdir, log=print)
    print(format_report(report))
    return 0 if report.ok else 1


def _cmd_make_fixtures(args: argparse.Namespace) -> int:
    out = Path(args.output).resolve()
    create_demo_project(out)
    print(f"演示夹具已生成: {out}")
    print("  - manifest.json         完整显式选择 + 缺轨补静音(可直接 build)")
    print("  - manifest.stop.json    缺轨策略 stop(应阻断)")
    print("  - manifest.blocked.json 故意不裁决歧义/无标签(plan 应返回 2)")
    print("  - order_mixed/ order_swapped/  流顺序不变性夹具")
    print("\n试跑:")
    print(f"  python3 -m audio_delivery.cli plan  -m {out}/manifest.json")
    print(f"  python3 -m audio_delivery.cli build -m {out}/manifest.json")
    print(f"  python3 -m audio_delivery.cli selftest --workdir {out}/selftest-work")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="audio_delivery",
        description="离线多音轨教学视频批量交付工具(Python + 本机 ffmpeg)",
    )
    p.add_argument("--version", action="version", version=f"audio_delivery {__version__}")
    sub = p.add_subparsers(dest="command", required=True)

    pp = sub.add_parser("plan", help="选轨裁决(不渲染), 输出 resolved_plan 与 plan_report")
    pp.add_argument("-m", "--manifest", required=True, help="清单 JSON 路径")
    pp.set_defaults(func=_cmd_plan)

    pb = sub.add_parser("build", help="完整构建并读回验证")
    pb.add_argument("-m", "--manifest", required=True, help="清单 JSON 路径")
    pb.set_defaults(func=_cmd_build)

    pv = sub.add_parser("verify", help="对产出 MP4 做读回验证")
    pv.add_argument("-m", "--manifest", required=True, help="清单 JSON 路径")
    pv.add_argument("--video", help="待验证 MP4(默认取清单 output.video_file)")
    pv.add_argument("--json", action="store_true", help="输出 JSON 结果")
    pv.add_argument("--write", action="store_true", help="把结果写入 report/verification_cli.json")
    pv.set_defaults(func=_cmd_verify)

    ps = sub.add_parser("selftest", help="自生成标识音端到端场景矩阵")
    ps.add_argument("--workdir", help="夹具/产物工作目录(默认临时目录)")
    ps.set_defaults(func=_cmd_selftest)

    pf = sub.add_parser("make-fixtures", help="生成演示夹具项目")
    pf.add_argument("-o", "--output", required=True, help="输出目录")
    pf.set_defaults(func=_cmd_make_fixtures)
    return p


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except KeyboardInterrupt:
        print("\n已中断。", file=sys.stderr)
        return 130
    except DeliveryError as e:
        print(f"\n✗ 未预期的交付错误 [{e.code}]: {e.message}", file=sys.stderr)
        return 1


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
