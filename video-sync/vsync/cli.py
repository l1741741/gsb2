"""Command line interface for the vsync offline alignment tool."""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import sys
from datetime import date
from fractions import Fraction
from pathlib import Path
from typing import Optional, Sequence

from . import __version__
from .manifest import ManifestError, load_manifest
from .media import MediaError, check_tools, extract_frame_png, probe_media
from .proxy import OverlapChoiceNeeded, ProxyOptions, build_proxy, parse_range
from .report import dump_json, render_find_html
from .timeline import build_project
from .timecode import TimecodeError, parse_tc, spec_for, format_full


class CliError(Exception):
    def __init__(self, message: str, exit_code: int = 1):
        super().__init__(message)
        self.exit_code = exit_code


def _find_dict(result) -> dict:
    q = result.query
    return {
        "query": {
            "text": q.text,
            "full_label": q.full_label(),
            "coord_seconds": str(q.coord),
            "date": q.date.isoformat(),
            "timecode": q.iso_label(),
            "spec": q.spec.describe(),
        },
        "cameras": result.cameras,
        "missing_cameras": result.missing,
    }


def _print_find(result) -> None:
    q = result.query
    print(f"查询节目时码: {q.full_label()}  （连续坐标 {float(q.coord):.3f}s，{q.spec.describe()}）")
    print("=" * 78)
    for cam in result.cameras:
        print(f"机位 {cam['camera_id']}  {cam['camera_label']}")
        matches = cam["matches"]
        if not matches:
            print("  ✗ 无任何文件覆盖该时刻（缺段）")
            continue
        overlap = len(matches) > 1
        if overlap:
            print(f"  ⚠ 检测到 {len(matches)} 个重叠候选，按要求全部列出、不替你选择：")
        for idx, m in enumerate(matches, 1):
            tag = f"候选{idx}" if overlap else "唯一匹配"
            print(f"  [{tag}] 文件 {m['file_id']}  {m['path']}")
            print(f"      文件覆盖节目区间: {m['segment_start']}  →  {m['segment_end']}")
            print(f"      实际画面定位: 解码帧 #{m['frame_index']} "
                  f"(PTS {m['frame_pts_seconds']:.4f}s, 文件帧率 {m['file_fps']})")
            print(f"      该帧对应的节目时码: {m['frame_program_time']}")
        print("-" * 78)
    if result.missing:
        print(f"缺段机位: {', '.join(result.missing)}")
    print("提示: `vsync grab` 会把每个候选的实际画面导出为 PNG；"
          "重叠候选会全部导出并在报告中标注来源。")


def cmd_tc(args: argparse.Namespace) -> int:
    import re as _re
    spec = spec_for(args.fps, args.df)
    if args.date:
        origin = date.fromisoformat(args.date)
    else:
        m = _re.search(r"(\d{4})[-/](\d{1,2})[-/](\d{1,2})", args.text)
        origin = date(int(m.group(1)), int(m.group(2)), int(m.group(3))) if m else date.today()
    tv = parse_tc(args.text, spec, origin, default_date=origin)
    print(f"输入:      {tv.text}")
    print(f"规格:      {spec.describe()}")
    print(f"归属日期:  {tv.date.isoformat()}（坐标零点 {origin.isoformat()} 00:00）")
    print(f"连续坐标:  {tv.coord} 秒 = {float(tv.coord):.6f} 秒")
    print(f"规范化:    {tv.full_label()}")
    from .timecode import format_coord
    bd, bl = format_coord(tv.coord, spec, origin)
    print(f"反格式化:  {bd.isoformat()} {bl}")
    if tv.coord >= 86400:
        print("跨午夜:    坐标 >= 86400，日期已滚动到次日（时码 HH 取模显示）")
    return 0


def cmd_probe(args: argparse.Namespace) -> int:
    info = probe_media(args.video)
    data = {
        "path": str(info.path), "codec": info.codec,
        "width": info.width, "height": info.height,
        "r_frame_rate": f"{info.frame_rate.numerator}/{info.frame_rate.denominator}" if info.frame_rate else None,
        "avg_frame_rate": f"{info.avg_frame_rate.numerator}/{info.avg_frame_rate.denominator}" if info.avg_frame_rate else None,
        "start_time": float(info.start_time),
        "duration_seconds": float(info.duration_seconds),
        "nb_frames": info.nb_frames,
        "has_audio": info.has_audio,
        "audio": [{"codec": a.codec, "sample_rate": a.sample_rate, "channels": a.channels}
                  for a in info.audio],
    }
    print(json.dumps(data, ensure_ascii=False, indent=2))
    return 0


def _load_project(manifest_path: str, probe: bool = True):
    try:
        manifest = load_manifest(manifest_path)
    except ManifestError as exc:
        raise CliError(str(exc), 2)
    try:
        project = build_project(manifest, probe=probe)
    except MediaError as exc:
        raise CliError(f"读取视频元数据失败: {exc}", 3)
    return manifest, project


def cmd_validate(args: argparse.Namespace) -> int:
    try:
        manifest = load_manifest(args.manifest)
    except ManifestError as exc:
        raise CliError(str(exc), 2)
    print(f"Manifest: {manifest.path}（格式 {manifest.source_format}）")
    print(f"项目: {manifest.project}")
    print(f"节目日: {manifest.program_date.isoformat()}  节目钟: {manifest.spec.describe()}")
    missing_files = [str(fe.path) for fe in manifest.all_files() if not fe.path.exists()]
    if missing_files:
        print("✗ 以下视频路径不存在:")
        for p in missing_files:
            print(f"  - {p}")
    try:
        project = build_project(manifest, probe=not args.no_probe)
    except MediaError as exc:
        print(f"✗ 读取视频元数据失败: {exc}", file=sys.stderr)
        return 1
    print("=" * 78)
    rc = 1 if missing_files else 0
    for ana in project.analysis():
        print(f"机位 {ana.camera_id}  {ana.label}  （{len(ana.segments)} 个文件段）")
        for s in ana.segments:
            d0, t0 = _fmt(s.pin, manifest.spec, manifest.program_date)
            d1, t1 = _fmt(s.end, manifest.spec, manifest.program_date)
            fps = f"{s.fps.numerator}/{s.fps.denominator}"
            print(f"  · {s.file_id:<4} {s.path.name}")
            print(f"      节目区间 {d0} {t0} -> {d1} {t1}  "
                  f"({float(s.duration):.3f}s, {s.frame_count} 帧 @ {fps}fps)")
            if not s.path.exists():
                rc = 1
        for g in ana.gaps:
            d0, t0 = _fmt(g.start, manifest.spec, manifest.program_date)
            d1, t1 = _fmt(g.end, manifest.spec, manifest.program_date)
            print(f"  ✗ 间隙 {d0} {t0} -> {d1} {t1}（{float(g.length()):.3f}s）"
                  f"  前接 {g.before} / 后接 {g.after}")
        for ov in ana.overlaps:
            d0, t0 = _fmt(ov.start, manifest.spec, manifest.program_date)
            d1, t1 = _fmt(ov.end, manifest.spec, manifest.program_date)
            print(f"  ⚠ 重叠 {d0} {t0} -> {d1} {t1}  候选文件: {', '.join(ov.file_ids)}")
        print("-" * 78)
    if missing_files:
        rc = 1
    print("校验完成：间隙与重叠均为数据的真实形态；查找时重叠会列出全部候选。")
    return rc


def _fmt(coord, spec, origin):
    from .timecode import format_coord
    d, t = format_coord(coord, spec, origin)
    return d.isoformat(), t


def cmd_find(args: argparse.Namespace) -> int:
    _check_ffmpeg()
    manifest, project = _load_project(args.manifest)
    try:
        result = project.find(args.tc, date_override=args.date)
    except TimecodeError as exc:
        raise CliError(str(exc), 2)
    _print_find(result)
    data = _find_dict(result)
    if args.json:
        dump_json(data, args.json)
        print(f"\nJSON 结果已写入: {args.json}")
    return 0


def _safe_name(s: str) -> str:
    return "".join(ch if ch.isalnum() or ch in ".-_" else "_" for ch in s)[:80]


def cmd_grab(args: argparse.Namespace) -> int:
    _check_ffmpeg()
    manifest, project = _load_project(args.manifest)
    try:
        result = project.find(args.tc, date_override=args.date)
    except TimecodeError as exc:
        raise CliError(str(exc), 2)
    outdir = Path(args.outdir)
    outdir.mkdir(parents=True, exist_ok=True)
    pick_set: set[tuple[str, str]] = set()
    for kv in args.pick or []:
        if "=" not in kv:
            raise CliError(f"--pick 需要形如 A=A1，收到 {kv!r}", 2)
        cid, fid = kv.split("=", 1)
        pick_set.add((cid.strip(), fid.strip()))
    exported: list[dict] = []
    image_map: dict[str, str] = {}
    for cam in result.cameras:
        if args.camera and cam["camera_id"] != args.camera:
            continue
        for m in cam["matches"]:
            if pick_set and (cam["camera_id"], m["file_id"]) not in pick_set:
                continue
            seg = next(s for s in project.segments
                       if s.camera_id == cam["camera_id"] and s.file_id == m["file_id"])
            fname = f"{cam['camera_id']}_{m['file_id']}_f{m['frame_index']:06d}.png"
            out_png = outdir / fname
            try:
                extract_frame_png(seg.path, m["frame_index"], out_png)
            except MediaError as exc:
                print(f"✗ 导出失败 {m['file_id']} 帧 {m['frame_index']}: {exc}", file=sys.stderr)
                continue
            rec = {**m, "exported_png": str(out_png)}
            exported.append(rec)
            image_map[f"{m['camera_id']}/{m['file_id']}/{m['frame_index']}"] = fname
            print(f"✓ {cam['camera_id']}/{m['file_id']}  帧 #{m['frame_index']} "
                  f"-> {out_png}")
    if not exported:
        raise CliError("没有导出任何画面（该节目时码在所选机位无覆盖，或选择过滤后无匹配）", 4)
    report = {"query": _find_dict(result)["query"], "exported": exported}
    json_path = Path(args.json) if args.json else outdir / "grab_report.json"
    dump_json(report, json_path)
    print(f"导出报告: {json_path}")
    if args.html:
        html_path = outdir / "report.html"
        rel_map = {}
        for key, fname in image_map.items():
            try:
                rel_map[key] = str((outdir / fname).resolve().relative_to(html_path.parent.resolve()))
            except ValueError:
                rel_map[key] = fname
        render_find_html(_find_dict(result), html_path, rel_map)
        print(f"HTML 报告: {html_path}")
    return 0


def cmd_proxy(args: argparse.Namespace) -> int:
    _check_ffmpeg()
    manifest, project = _load_project(args.manifest)
    try:
        r0, r1 = parse_range(project, args.fro, args.to, args.date)
    except (TimecodeError, ValueError) as exc:
        raise CliError(str(exc), 2)
    picks: dict[str, str] = {}
    for kv in args.pick or []:
        if "=" not in kv:
            raise CliError(f"--pick 需要形如 A=A1，收到 {kv!r}", 2)
        cid, fid = kv.split("=", 1)
        picks[cid.strip()] = fid.strip()
    tw, th = (int(x) for x in args.tile.lower().split("x"))
    opts = ProxyOptions(
        r0=r0, r1=r1, fps=_parse_fps_arg(args.fps),
        cameras=[c.strip() for c in args.cameras.split(",") if c.strip()] if args.cameras else None,
        picks=picks, overlap_policy=args.policy,
        tile_w=tw, tile_h=th, audio_mode=args.audio,
    )
    try:
        result = build_proxy(project, args.out, opts)
    except OverlapChoiceNeeded as exc:
        print("范围内存在重叠，候选如下（工具不替你选择）：", file=sys.stderr)
        for ch in exc.choices:
            print(f"\n机位 {ch['camera_id']}  重叠区间 {ch['range']}", file=sys.stderr)
            for c in ch["candidates"]:
                print(f"  --pick {ch['camera_id']}={c['file_id']}   "
                      f"{c['path']}  [{c['program_start']} .. {c['program_end']}]",
                      file=sys.stderr)
        print("\n请用 --pick 机位=文件 指定，或加 --policy first|last 采用确定性策略。",
              file=sys.stderr)
        raise CliError("存在未解决的重叠候选", 2)
    except MediaError as exc:
        raise CliError(f"代理渲染失败: {exc}", 3)
    p = result["probe"]
    print(f"代理片已生成: {result['path']}")
    print(f"计划/来源清单: {result['plan_path']}")
    print(f"画面: {p['width']}x{p['height']} {p['codec']}  "
          f"视频时长 {p['video_duration']:.3f}s  音频时长 {p['audio_duration']}  "
          f"有音频流: {p['has_audio']}")
    return 0


def _parse_fps_arg(s: str) -> Fraction:
    from .timecode import parse_rate
    return parse_rate(s)


def cmd_demo(args: argparse.Namespace) -> int:
    _check_ffmpeg()
    from .sample import generate_sample_dataset
    info = generate_sample_dataset(args.dir)
    print(f"样例数据集已生成: {info['root']}")
    print(f"  manifest: {info['manifest']}")
    print(f"  人工标注 CSV: {info['csv']}")
    print("下一步:")
    print(f"  python3 -m vsync validate {info['manifest']}")
    print(f"  python3 -m vsync find {info['manifest']} --tc 2026-12-01T00:00:00:00")
    return 0


def cmd_selftest(args: argparse.Namespace) -> int:
    _check_ffmpeg()
    from .selftest import run_all
    workdir = Path(args.workdir) if args.workdir else None
    checks = run_all(workdir, log=print)
    failed = [c for c in checks if not c.ok]
    print("\n" + "=" * 78)
    for c in checks:
        print(f"[{'PASS' if c.ok else 'FAIL'}] {c.name}" + (f" — {c.detail}" if c.detail and not c.ok else ""))
    print("=" * 78)
    print(f"自检 {len(checks) - len(failed)}/{len(checks)} 通过")
    return 0 if not failed else 1


def _check_ffmpeg() -> None:
    try:
        check_tools()
    except MediaError as exc:
        raise CliError(str(exc), 3)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="vsync", description="离线多机位节目时钟查找与分屏代理工具（ffmpeg 驱动，仅用 Python 标准库）")
    p.add_argument("--version", action="version", version=f"vsync {__version__}")
    sub = p.add_subparsers(dest="command", required=True)

    sp = sub.add_parser("tc", help="解析/校验节目时码（含非整数帧率与跨午夜）")
    sp.add_argument("text")
    sp.add_argument("--fps", default="25", help="帧率，如 25 / 29.97 / 24000/1001（默认 25）")
    sp.add_argument("--df", action="store_true", help="29.97/59.94 使用 SMPTE 丢帧计数")
    sp.add_argument("--date", help="裸时码归属日期 YYYY-MM-DD（默认 2000-01-01，仅演示用）")
    sp.set_defaults(func=cmd_tc)

    sp = sub.add_parser("probe", help="用 ffprobe 查看视频真实帧率/时长/帧数/音频")
    sp.add_argument("video")
    sp.set_defaults(func=cmd_probe)

    sp = sub.add_parser("validate", help="加载标注并列出每机位段、间隙、重叠")
    sp.add_argument("manifest")
    sp.add_argument("--no-probe", action="store_true", help="不调用 ffprobe（用标注帧率估算）")
    sp.set_defaults(func=cmd_validate)

    sp = sub.add_parser("find", help="按节目时码查找各机位对应的文件与实际帧")
    sp.add_argument("manifest")
    sp.add_argument("--tc", required=True, help="节目时码，可带日期前缀")
    sp.add_argument("--date", help="裸时码的默认日期（覆盖 manifest 节目日）")
    sp.add_argument("--json", help="把完整结果写入 JSON 文件")
    sp.set_defaults(func=cmd_find)

    sp = sub.add_parser("grab", help="导出节目时码对应各机位的实际画面 PNG（重叠导出全部候选）")
    sp.add_argument("manifest")
    sp.add_argument("--tc", required=True)
    sp.add_argument("--date")
    sp.add_argument("--outdir", required=True)
    sp.add_argument("--camera", help="只导出指定机位 id")
    sp.add_argument("--pick", action="append", help="过滤：机位=文件id（可重复）")
    sp.add_argument("--html", action="store_true",
                    help="同时在 outdir 生成 report.html 图文报告")
    sp.add_argument("--json", help="报告 JSON 路径（默认 outdir/grab_report.json）")
    sp.set_defaults(func=cmd_grab)

    sp = sub.add_parser("proxy", help="选定范围生成低分辨率分屏代理片")
    sp.add_argument("manifest")
    sp.add_argument("--from", dest="fro", required=True, help="起始节目时码")
    sp.add_argument("--to", required=True, help="结束节目时码")
    sp.add_argument("--date")
    sp.add_argument("--out", required=True, help="输出 mp4 路径")
    sp.add_argument("--cameras", help="逗号分隔机位 id（默认全部）")
    sp.add_argument("--pick", action="append", help="重叠选择：机位=文件id（可重复）")
    sp.add_argument("--policy", choices=["ask", "first", "last"], default="ask",
                    help="重叠处理：ask=列出候选并报错（默认）；first/last=确定性策略")
    sp.add_argument("--fps", default="25", help="代理输出帧率（默认 25）")
    sp.add_argument("--tile", default="480x270", help="每个机位瓦片分辨率（默认 480x270）")
    sp.add_argument("--audio", choices=["mix", "silence"], default="mix",
                    help="音频床：混合所选片段音频或静音（时长与视频严格对齐）")
    sp.set_defaults(func=cmd_proxy)

    sp = sub.add_parser("demo", help="生成自包含的带帧号样例数据集")
    sp.add_argument("dir")
    sp.set_defaults(func=cmd_demo)

    sp = sub.add_parser("selftest", help="运行分段边界/跨午夜/重叠/代理的完整自验证")
    sp.add_argument("--workdir", help="产物目录（默认 video-sync/tmp/selftest）")
    sp.set_defaults(func=cmd_selftest)
    return p


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except CliError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return exc.exit_code
    except (ManifestError, TimecodeError, ValueError, MediaError) as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("中断", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
