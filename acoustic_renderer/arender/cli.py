"""命令行入口：

    python -m arender render  config.json [--block-size N]
                              [--tail-mode full|original]
                              [--on-clip error|attenuate]
    python -m arender samples 目标目录 [--force]
    python -m arender inspect config.json
"""

from __future__ import annotations

import argparse
import sys

from .config import load_config
from .engine import render
from .errors import ARenderError, ClippingError
from .samples import make_samples


def _print_result(result) -> None:
    print(f"输出文件:   {result.output_path}")
    print(f"读回报告:   {result.report_path}")
    print(f"采样率:     {result.frame_rate} Hz")
    print(f"输入/输出:  {result.input_frames} / {result.output_frames} 帧"
          f"（尾部模式 {result.tail_mode}）")
    if result.attenuation_factor != 1.0:
        print(f"超限处理:   统一衰减系数 {result.attenuation_factor:.6f}"
              "（左右同比例）")
    else:
        print("超限处理:   未触发衰减")
    for label in ("L", "R"):
        st = result.channels[label]
        print(
            f"  {label} 峰值: {st.float_peak:.6f} @采样 {st.float_peak_at}"
            f"，超限 {st.clip_count} 处"
        )
    print("路由读回:")
    for r in result.routes:
        if not r.enabled:
            print(f"  - {r.name} [{r.input_channel}->{r.output_channel}] 已跳过")
            continue
        print(
            f"  - {r.name} [{r.input_channel}->{r.output_channel}] "
            f"响应 {r.response_frames} 帧, 延迟 {r.delay_samples}, "
            f"增益 {r.gain_linear:.6g}, 消耗输入 {r.input_frames_consumed} 帧, "
            f"独立贡献峰值 {r.contribution_peak:.6f} @ {r.contribution_peak_at}"
        )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m arender",
        description="离线声学补偿试听渲染器（立体声 PCM × 四条单声道响应）",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_render = sub.add_parser("render", help="按配置渲染立体声 WAV")
    p_render.add_argument("config", help="路由配置 JSON 路径")
    p_render.add_argument("--block-size", type=int, default=None,
                          help="覆盖配置中的 I/O 块长（帧数）")
    p_render.add_argument("--tail-mode", choices=("full", "original"),
                          default=None, help="覆盖尾部模式")
    p_render.add_argument("--on-clip", choices=("error", "attenuate"),
                          default=None, help="覆盖超限处理方式")

    p_samples = sub.add_parser("samples", help="生成脉冲样例与示例配置")
    p_samples.add_argument("target_dir", help="必须为空或不存在的目录")
    p_samples.add_argument("--force", action="store_true",
                           help="允许写入已存在但非空的目录")

    p_inspect = sub.add_parser("inspect", help="只校验配置并打印路由表")
    p_inspect.add_argument("config", help="路由配置 JSON 路径")

    args = parser.parse_args(argv)

    try:
        if args.command == "samples":
            paths = make_samples(args.target_dir, force=args.force)
            print(f"已在 {args.target_dir} 生成 {len(paths)} 个样例文件:")
            for name in sorted(paths):
                print(f"  - {name}")
            return 0

        cfg = load_config(args.config)
        if getattr(args, "block_size", None) is not None:
            cfg.block_size = args.block_size
        if getattr(args, "tail_mode", None) is not None:
            cfg.tail_mode = args.tail_mode
        if getattr(args, "on_clip", None) is not None:
            cfg.on_clip = args.on_clip

        if args.command == "inspect":
            print(f"输入: {cfg.input_path}")
            print(f"输出: {cfg.output_path}")
            print(f"块长: {cfg.block_size} 帧, 尾部: {cfg.tail_mode}, "
                  f"超限: {cfg.on_clip}")
            for r in cfg.routes:
                state = "启用" if r.enabled else "跳过"
                extra = ""
                if r.enabled:
                    extra = (f", 响应={cfg.resolve(r.response_path)}, "
                             f"延迟={r.delay_samples}, 增益={r.gain:g}")
                print(f"  [{state}] {r.label}{extra}")
            if not cfg.active_routes:
                print("注意: 没有启用的路由，输出将是与输入等长的静音")
            return 0

        result = render(cfg)
        _print_result(result)
        return 0

    except ClippingError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 3
    except ARenderError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 2
    except FileNotFoundError as exc:
        print(f"错误: 文件不存在: {exc.filename}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
