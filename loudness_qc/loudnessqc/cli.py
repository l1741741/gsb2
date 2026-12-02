"""命令行入口。

用法：
  python3 -m loudnessqc demo --workdir ./demo_out
      生成阶跃/尖峰/静音/偏置/常规素材 + 示例清单，跑完整流水线并出报告
  python3 -m loudnessqc generate-fixtures --outdir ./fixtures [--no-video]
  python3 -m loudnessqc measure <媒体文件> [<媒体文件> ...]
  python3 -m loudnessqc run --manifest manifest.json --outdir ./adjusted
"""

from __future__ import annotations

import argparse
import json
import os
import sys

from .analyzer import measure_file
from .fixtures import FIXTURE_BUILDERS, generate_all, write_media
from .mediaio import MediaError, require_ffmpeg
from .pipeline import load_manifest, run_pipeline, save_report
from .report import render_markdown

DEMO_MANIFEST = {
    "max_true_peak_dbfs": -2.0,
    "base_dir": "fixtures",
    "clips": [
        {"id": "step-clip", "file": "fixture_step.mov", "target_lufs": -23.0},
        {"id": "spike-clip", "file": "fixture_spike.mov", "target_lufs": -23.0},
        {"id": "silent-clip", "file": "fixture_silence.mov", "target_lufs": -23.0},
        {"id": "asymmetric-clip", "file": "fixture_asymmetric.mov",
         "target_lufs": -23.0},
        {"id": "tone-clip", "file": "fixture_tone.mov", "target_lufs": -23.0},
    ],
}


def _print_measurement(m: dict) -> None:
    print(json.dumps(m, ensure_ascii=False, indent=2))


def cmd_measure(args) -> int:
    require_ffmpeg()
    rc = 0
    for path in args.paths:
        try:
            m = measure_file(path, cross_check=not args.no_crosscheck)
        except MediaError as exc:
            print(f"[错误] {path}: {exc}", file=sys.stderr)
            rc = 1
            continue
        _print_measurement(m)
    return rc


def cmd_generate(args) -> int:
    require_ffmpeg()
    paths = generate_all(args.outdir, with_video=not args.no_video)
    for name, path in paths.items():
        print(f"{name:12s} -> {path}")
    return 0


def cmd_run(args) -> int:
    require_ffmpeg()
    manifest = load_manifest(args.manifest)
    report = run_pipeline(manifest, args.outdir,
                          cross_check=not args.no_crosscheck)
    save_report(report, os.path.join(args.outdir, "report.json"))
    md = render_markdown(report)
    md_path = os.path.join(args.outdir, "report.md")
    with open(md_path, "w", encoding="utf-8") as fh:
        fh.write(md)
    print(md)
    print(f"\nJSON 报告：{os.path.join(args.outdir, 'report.json')}")
    print(f"Markdown 报告：{md_path}")
    return 0 if report["overall_pass"] else 2


def cmd_demo(args) -> int:
    require_ffmpeg()
    work = os.path.abspath(args.workdir)
    fix_dir = os.path.join(work, "fixtures")
    out_dir = os.path.join(work, "adjusted")
    os.makedirs(work, exist_ok=True)

    print("== 1/3 生成合成测试素材（阶跃/尖峰/静音/单声道偏置/常规） ==")
    generate_all(fix_dir, with_video=not args.no_video)
    if args.no_video:
        for clip in DEMO_MANIFEST["clips"]:
            clip["file"] = clip["file"].replace(".mov", ".wav")

    manifest_path = os.path.join(work, "manifest.json")
    manifest = dict(DEMO_MANIFEST)
    manifest["base_dir"] = fix_dir
    with open(manifest_path, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=2)
    print(f"清单已写入：{manifest_path}")

    print("\n== 2/3 + 3/3 首轮测量 -> 增益调整 -> 二次实测 ==")
    loaded = load_manifest(manifest_path)
    report = run_pipeline(loaded, out_dir,
                          cross_check=not args.no_crosscheck)
    save_report(report, os.path.join(work, "report.json"))
    md_path = os.path.join(work, "report.md")
    with open(md_path, "w", encoding="utf-8") as fh:
        fh.write(render_markdown(report))
    print(render_markdown(report))
    print(f"\n试听输出目录：{out_dir}")
    print(f"JSON 报告：{os.path.join(work, 'report.json')}")
    print(f"Markdown 报告：{md_path}")
    return 0 if report["overall_pass"] else 2


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="loudnessqc",
        description="离线响度验收与调整工具（BS.1770-4，零第三方 Python 依赖）",
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_meas = sub.add_parser("measure", help="测量一个或多个媒体文件")
    p_meas.add_argument("paths", nargs="+")
    p_meas.add_argument("--no-crosscheck", action="store_true",
                        help="跳过 ffmpeg ebur128 交叉验证")
    p_meas.set_defaults(func=cmd_measure)

    p_gen = sub.add_parser("generate-fixtures", help="生成合成测试素材")
    p_gen.add_argument("--outdir", required=True)
    p_gen.add_argument("--no-video", action="store_true",
                       help="只生成 WAV，不封装带时间码画面的 MOV")
    p_gen.set_defaults(func=cmd_generate)

    p_run = sub.add_parser("run", help="按清单执行完整验收流水线")
    p_run.add_argument("--manifest", required=True)
    p_run.add_argument("--outdir", required=True)
    p_run.add_argument("--no-crosscheck", action="store_true")
    p_run.set_defaults(func=cmd_run)

    p_demo = sub.add_parser("demo", help="一键生成素材并跑完整演示")
    p_demo.add_argument("--workdir", default="./loudness_demo")
    p_demo.add_argument("--no-video", action="store_true")
    p_demo.add_argument("--no-crosscheck", action="store_true")
    p_demo.set_defaults(func=cmd_demo)
    return parser


def main(argv=None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except (MediaError, ValueError) as exc:
        print(f"[错误] {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
