"""命令行入口：python3 -m ledwall <子命令>。"""

import argparse
import json
import sys

from .ffmpeg import FFmpegError, probe
from .layout import VALID_COLOR_ORDERS, LayoutError, load_layout
from .packetize import BuildError, build, is_complete_output
from .preview import serve
from .reconstruct import OutputError, WallOutput, write_png
from .sample import generate as generate_sample


def _probe_size(video):
    info = probe(video)
    return info["width"], info["height"], info


def cmd_gen_sample(args):
    info = generate_sample(args.dir)
    print("已生成示例素材：")
    for key in ("video", "layout", "invalid_layout"):
        print(f"  {key}: {info[key]}")
    print(f"  规格: {info['width']}x{info['height']} @ {info['fps']}fps, "
          f"{info['frames']} 帧，无损 rgb24 AVI")


def cmd_build(args):
    width, height, info = _probe_size(args.video)
    print(f"素材: {args.video}  {width}x{height}  {info['fps']:.3f} fps")
    try:
        layout = load_layout(args.layout, width, height)
    except LayoutError as exc:
        print("布板图校验失败：", file=sys.stderr)
        for err in exc.errors:
            print(f"  - {err}", file=sys.stderr)
        return 2
    for w in layout.warnings:
        print(f"警告: {w}")
    print(f"布板图校验通过：{len(layout.panels)} 块板，{len(layout.chains)} 条链")
    try:
        manifest = build(args.video, layout, args.out, max_frames=args.max_frames)
    except BuildError as exc:
        print(f"构建失败（第 {exc.frame_index} 帧附近）：{exc}", file=sys.stderr)
        print(f"残留输出位于 {args.out}，其中 build_failed.json 标记了失败位置，"
              "不会被识别为完整成品", file=sys.stderr)
        return 1
    print(f"完成：{manifest['frame_count']} 帧 -> {args.out}")
    print(f"  每帧 {manifest['frame_byte_length']} 字节，说明文件 manifest.json，"
          f"超限统计 stats.json")
    for recv in manifest["receivers"]:
        print(f"  接收卡 {recv['name']}（链 {recv['chain']}）："
              f"帧内字节起点 {recv['frame_byte_offset']}，"
              f"{len(recv['panel_order'])} 块板")
    return 0


def cmd_validate(args):
    width, height, _ = _probe_size(args.video)
    try:
        layout = load_layout(args.layout, width, height)
    except LayoutError as exc:
        print("布板图校验失败：", file=sys.stderr)
        for err in exc.errors:
            print(f"  - {err}", file=sys.stderr)
        return 2
    print(f"校验通过：墙面 {layout.wall_width}x{layout.wall_height}，"
          f"{len(layout.panels)} 块板")
    for w in layout.warnings:
        print(f"警告: {w}")
    return 0


def cmd_chain_set(args):
    with open(args.layout, encoding="utf-8") as f:
        raw = json.load(f)
    chains = raw.get("chains")
    if not isinstance(chains, list):
        print("布板图缺少 chains 数组", file=sys.stderr)
        return 2
    target = next((c for c in chains if c.get("id") == args.chain), None)
    if target is None:
        print(f"链 {args.chain!r} 不存在；现有链："
              f"{[c.get('id') for c in chains]}", file=sys.stderr)
        return 2

    changes = []
    if args.brightness_max is not None:
        if not 0 <= args.brightness_max <= 255:
            print("brightness_max 必须在 0..255", file=sys.stderr)
            return 2
        old = target.get("brightness_max", 255)
        target["brightness_max"] = args.brightness_max
        changes.append(f"brightness_max {old} -> {args.brightness_max}")
    if args.color_order is not None:
        if args.color_order not in VALID_COLOR_ORDERS:
            print("color_order 必须是 RGB 或 GRB", file=sys.stderr)
            return 2
        old = target.get("color_order", "RGB")
        target["color_order"] = args.color_order
        changes.append(f"color_order {old} -> {args.color_order}")
    if not changes:
        print("没有指定要修改的项（--brightness-max / --color-order）", file=sys.stderr)
        return 2

    # 只写目标链；其他链的字段原样保留
    with open(args.layout, "w", encoding="utf-8") as f:
        json.dump(raw, f, ensure_ascii=False, indent=2)
    print(f"已更新链 {args.chain!r}：{', '.join(changes)}")
    print("其余链未改动。重新执行 build 后新设置才会进入字节输出。")
    return 0


def cmd_preview(args):
    try:
        server, output = serve(args.out, host=args.host, port=args.port)
    except OutputError as exc:
        print(f"无法打开输出目录：{exc}", file=sys.stderr)
        return 2
    print(f"预览服务已启动: http://{args.host}:{args.port}/")
    print(f"成品 {output.frame_count} 帧 @ {output.fps} fps，"
          f"墙面 {output.wall_w}x{output.wall_h}，Ctrl-C 停止")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n停止预览")
    finally:
        server.server_close()
    return 0


def cmd_proof(args):
    try:
        output = WallOutput(args.out)
    except OutputError as exc:
        print(f"无法打开输出目录：{exc}", file=sys.stderr)
        return 2
    rgb = output.reconstruct_wall(args.frame)
    rects = None
    if not args.no_grid:
        rects = []
        for p in output.manifest["panels"]:
            fw, fh = p["panel_width"], p["panel_height"]
            if p["rotation"] in (90, 270):
                fw, fh = fh, fw
            rects.append((p["x"], p["y"], fw, fh))
    write_png(args.png, rgb, output.wall_w, output.wall_h, rects)
    print(f"已导出第 {args.frame + 1} 帧（索引 {args.frame}）墙面校样：{args.png}")
    return 0


def build_parser():
    parser = argparse.ArgumentParser(
        prog="ledwall",
        description="LED 墙视频布板预览与转包工具（ffmpeg + Python 标准库）",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("gen-sample", help="生成自带数字短片与不对称布板例")
    p.add_argument("dir", help="示例输出目录")
    p.set_defaults(func=cmd_gen_sample)

    p = sub.add_parser("build", help="解码视频并按布板图转包")
    p.add_argument("--video", required=True)
    p.add_argument("--layout", required=True, help="JSON 布板图")
    p.add_argument("--out", required=True, help="转包输出目录")
    p.add_argument("--max-frames", type=int, default=None,
                   help="只处理前 N 帧（调试用）")
    p.set_defaults(func=cmd_build)

    p = sub.add_parser("validate", help="只校验布板图，不写输出")
    p.add_argument("--video", required=True)
    p.add_argument("--layout", required=True)
    p.set_defaults(func=cmd_validate)

    p = sub.add_parser("chain-set", help="修改单条链的亮度上限/颜色序，不动其他链")
    p.add_argument("--layout", required=True)
    p.add_argument("--chain", required=True)
    p.add_argument("--brightness-max", type=int, default=None, dest="brightness_max")
    p.add_argument("--color-order", choices=VALID_COLOR_ORDERS, default=None)
    p.set_defaults(func=cmd_chain_set)

    p = sub.add_parser("preview", help="浏览器回放预览与点击查地址")
    p.add_argument("--out", required=True)
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8765)
    p.set_defaults(func=cmd_preview)

    p = sub.add_parser("proof", help="导出某一帧的墙面校样 PNG")
    p.add_argument("--out", required=True)
    p.add_argument("--frame", type=int, required=True, help="帧索引，从 0 起")
    p.add_argument("--png", required=True)
    p.add_argument("--no-grid", action="store_true", help="不画板缝描边")
    p.set_defaults(func=cmd_proof)
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except FFmpegError as exc:
        print(f"ffmpeg 错误：{exc}", file=sys.stderr)
        return 3
    except (OutputError, LayoutError) as exc:
        print(str(exc), file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
