"""Command line interface: ``python3 -m aspect_audit inspect ...``."""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from . import __version__
from .engine import AuditConfig, run_inspection
from .media import MediaError, probe


def parse_time_value(value) -> float:
    """Accept seconds (number/string) or ``mm:ss`` / ``hh:mm:ss`` strings."""
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip()
    parts = text.split(":")
    if len(parts) <= 1:
        return float(text)
    nums = [float(p) for p in parts]
    seconds = 0.0
    for n in nums:
        seconds = seconds * 60 + n
    return seconds


def load_windows_json(path: str) -> list[dict]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if isinstance(data, list):
        raw_windows = data
    elif isinstance(data, dict):
        raw_windows = data.get("windows") or data.get("time_windows") or []
    else:
        raise ValueError("时间窗配置必须是 JSON 数组或含 windows 数组的对象")
    windows: list[dict] = []
    for i, w in enumerate(raw_windows):
        if not isinstance(w, dict):
            raise ValueError(f"第 {i+1} 个时间窗格式错误: {w!r}")
        start = parse_time_value(w.get("start", w.get("in")))
        end = parse_time_value(w.get("end", w.get("out")))
        if end <= start:
            raise ValueError(f"时间窗 {w.get('id', i+1)} 的 end 必须大于 start")
        windows.append({
            "id": str(w.get("id") or w.get("name") or f"w{i+1}"),
            "start": start,
            "end": end,
            "label": str(w.get("label") or w.get("title") or ""),
        })
    return windows


def parse_cli_windows(specs: list[str], base_count: int) -> list[dict]:
    windows = []
    for j, spec in enumerate(specs):
        parts = spec.split(":")
        if len(parts) == 2:
            wid, s_text, e_text = f"w{base_count + j + 1}", parts[0], parts[1]
        elif len(parts) == 3:
            wid, s_text, e_text = parts
        else:
            raise ValueError(
                f"--window 格式应为 START:END 或 ID:START:END，收到: {spec!r}")
        start = parse_time_value(s_text)
        end = parse_time_value(e_text)
        if end <= start:
            raise ValueError(f"--window {spec} 的结束时间必须大于开始时间")
        windows.append({"id": wid, "start": start, "end": end, "label": ""})
    return windows


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python3 -m aspect_audit",
        description="离线视频画幅巡检：对比母版与转码交付版在抽检时间窗内的有效画面边界。"
                    "仅依赖 Python 标准库与本机 ffmpeg/ffprobe。")
    parser.add_argument("--version", action="version", version=f"aspect_audit {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    p_ins = sub.add_parser("inspect", help="对两段视频执行画幅巡检并生成报告")
    p_ins.add_argument("--master", required=True, help="母版视频路径")
    p_ins.add_argument("--deliverable", required=True, help="转码交付版视频路径")
    p_ins.add_argument("--windows", help="抽检时间窗 JSON 文件路径")
    p_ins.add_argument("--window", action="append", default=[],
                       help="抽检窗，格式 START:END（秒或 mm:ss）或 ID:START:END；可重复")
    p_ins.add_argument("--out", default="aspect-report", help="报告输出目录（默认 aspect-report）")
    p_ins.add_argument("--sample-fps", type=float, default=4.0, help="每窗采样帧率（默认 4）")
    p_ins.add_argument("--max-samples", type=int, default=120, help="每窗最大采样帧数（默认 120）")
    p_ins.add_argument("--analysis-width", type=int, default=384, help="分析帧宽度 px（默认 384）")
    p_ins.add_argument("--black-threshold", type=int, default=26,
                       help="黑场亮度阈值 0-255（默认 26）")
    p_ins.add_argument("--support-cut", type=float, default=None,
                        help="行/列支撑剖面固定阈值（默认自适应）")
    p_ins.add_argument("--aspect-tol", type=float, default=0.04,
                       help="画幅比一致容差（相对差，默认 0.04）")
    p_ins.add_argument("--iou-tol", type=float, default=0.90, help="边界 IoU 阈值（默认 0.90）")
    p_ins.add_argument("--edge-tol", type=float, default=0.03, help="边偏差阈值（默认 0.03）")
    p_ins.add_argument("--screenshot-width", type=int, default=560,
                        help="证据截图单侧宽度 px（默认 560）")
    p_ins.add_argument("--no-screenshots", action="store_true", help="不生成并排截图")
    p_ins.add_argument("--strict", action="store_true",
                       help="存在确认差异或待确认项时以退出码 2 结束")

    p_probe = sub.add_parser("probe", help="查看单个视频的显示坐标变换信息")
    p_probe.add_argument("path", help="视频路径")
    p_probe.add_argument("--json", action="store_true", help="输出 JSON")
    return parser


def cmd_probe(args: argparse.Namespace) -> int:
    tr = probe(args.path)
    if args.json:
        print(json.dumps(tr.to_dict(), ensure_ascii=False, indent=2))
    else:
        d = tr.to_dict()
        print(f"文件:        {d['path']}")
        print(f"编码尺寸:    {d['coded_width']}x{d['coded_height']} ({d['codec']})")
        print(f"SAR:         {d['sample_aspect_ratio']}")
        print(f"旋转:        {d['rotation_deg']}° (Display Matrix)")
        print(f"显示坐标:    {d['display_width']}x{d['display_height']} 方形像素")
        print(f"帧率/时长:   {d['fps']:.3f} fps / {d['duration_sec']}")
        print(f"ffmpeg 链:   {tr.filter_chain(384, tr.out_height(384), 'gray')}")
    return 0


def cmd_inspect(args: argparse.Namespace) -> int:
    windows: list[dict] = []
    if args.windows:
        windows.extend(load_windows_json(args.windows))
    windows.extend(parse_cli_windows(args.window, len(windows)))
    if not windows:
        print("错误：必须通过 --windows 配置文件或至少一个 --window 指定抽检时间窗。",
              file=sys.stderr)
        return 2

    cfg = AuditConfig(
        master=args.master, deliverable=args.deliverable, windows=windows,
        out_dir=args.out, sample_fps=args.sample_fps, max_samples=args.max_samples,
        analysis_width=args.analysis_width, black_threshold=args.black_threshold,
        support_cut=args.support_cut, aspect_tol=args.aspect_tol,
        iou_tol=args.iou_tol, edge_tol=args.edge_tol,
        screenshot_width=args.screenshot_width, screenshots=not args.no_screenshots,
        strict=args.strict)

    print(f"[aspect_audit] 母版:     {cfg.master}")
    print(f"[aspect_audit] 交付版:   {cfg.deliverable}")
    print(f"[aspect_audit] 时间窗:   {len(windows)} 个 -> "
          + ", ".join(f"{w['id']}({w['start']:.2f}-{w['end']:.2f}s)" for w in windows))
    report = run_inspection(cfg)
    paths = report["_report_paths"]
    print(f"[aspect_audit] 报告:     {paths['markdown']}")
    print(f"[aspect_audit] 数据:     {paths['json']}")

    n_diff = n_review = n_black = n_switch = 0
    for f in report["findings"]:
        if f["type"] == "cross_file_difference":
            n_diff += 1
            shot = f.get("screenshot") or "（截图失败）"
            print(f"  [差异] {f['id']} 窗口 {f['window_id']}: {f['title']}")
            print(f"         截图: {Path(paths['dir']) / shot if f.get('screenshot') else shot}")
        elif f["type"] == "needs_review":
            n_review += 1
            print(f"  [待确认] {f['id']} 窗口 {f['window_id']}: {f['title']}")
        elif f["type"] == "black_window":
            n_black += 1
            print(f"  [全黑窗] {f['id']} 窗口 {f['window_id']}: {f['title']}")
        elif f["type"] == "internal_switch":
            n_switch += 1
            print(f"  [片内切换] {f['id']} {f['title']}")

    print(f"[aspect_audit] 汇总: 确认跨片差异 {n_diff}，片内画幅切换 {n_switch}，"
          f"全黑窗 {n_black}，待确认 {n_review}，截图 {len(report['screenshots'])} 张")
    if cfg.strict and (n_diff or n_review):
        return 2
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "probe":
            return cmd_probe(args)
        if args.command == "inspect":
            return cmd_inspect(args)
        parser.error(f"未知子命令: {args.command}")  # pragma: no cover
    except MediaError as exc:
        print(f"[aspect_audit] 媒体错误: {exc}", file=sys.stderr)
        return 1
    except (ValueError, FileNotFoundError) as exc:
        print(f"[aspect_audit] 参数/配置错误: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
