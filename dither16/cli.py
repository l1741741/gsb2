"""dither16 命令行：make-fixture / convert / verify 三个子命令。"""
from __future__ import annotations

import argparse
import os
import sys

from . import __version__
from .dither import (
    DEFAULT_MODES,
    DEFAULT_SEED,
    MODES,
    MODE_LABELS_ZH,
    gain_tag,
    parse_window,
)
from .fixture import write_fixture
from .pipeline import process_file, render_error_wav, resolve_error_gain
from .report import build_report, format_report_text, write_report_files
from .selftest import run_verify
from .wavio import WavError, read_wav_info


def _parse_modes(text: str) -> list[str]:
    modes: list[str] = []
    for part in text.split(","):
        m = part.strip().lower()
        if not m:
            continue
        if m not in MODES:
            raise argparse.ArgumentTypeError(
                f"未知模式 {m!r}；可选：{', '.join(MODES)}"
            )
        if m not in modes:
            modes.append(m)
    if not modes:
        raise argparse.ArgumentTypeError("--modes 至少需要一个模式")
    return modes


def _parse_seed(text: str) -> int:
    try:
        return int(text, 0)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"种子必须是整数（可写 0x 十六进制）：{text!r}") from exc


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="dither_wav.py",
        description="24 位 PCM WAV → 16 位试听版：四舍五入 / TPDF 抖动 / 一阶误差反馈，"
        "并输出实际量化误差的峰值、RMS、分频段能量与左右相关性报告（纯标准库，离线运行）。",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "示例:\n"
            "  python3 dither_wav.py make-fixture -o samples/fixture.wav\n"
            "  python3 dither_wav.py convert samples/fixture.wav -o out \\\n"
            "      --modes trunc,round,tpdf,efb --seed 20261207 --save-error\n"
            "  python3 dither_wav.py convert in24.wav -o out --gain-db 6 --seed 20261207\n"
            "  python3 dither_wav.py verify\n"
        ),
    )
    parser.add_argument("--version", action="version", version=f"dither16 {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    p_fix = sub.add_parser("make-fixture", help="生成三段式 24 位立体声自检样片")
    p_fix.add_argument("-o", "--out", required=True, help="输出 WAV 路径（同时写 .sections.json）")
    p_fix.add_argument("--rate", type=int, default=48000, choices=(44100, 48000, 96000),
                       help="采样率，默认 48000")
    p_fix.set_defaults(func=_cmd_make_fixture)

    p_conv = sub.add_parser("convert", help="把一个或多个 24 位 WAV 转成 16 位并出比对报告")
    p_conv.add_argument("inputs", nargs="+", help="输入 24 位 PCM WAV（单/立体声），可给多个")
    p_conv.add_argument("-o", "--outdir", default="dither_out", help="输出目录（默认 ./dither_out）")
    p_conv.add_argument(
        "--modes", type=_parse_modes, default=list(DEFAULT_MODES),
        help=f"逗号分隔的模式，可选 {', '.join(MODES)}；默认 {','.join(DEFAULT_MODES)}",
    )
    p_conv.add_argument("--seed", type=_parse_seed, default=DEFAULT_SEED,
                        help=f"抖动种子（整数，可 0x），默认 {DEFAULT_SEED}")
    p_conv.add_argument("--gain-db", type=float, default=0.0,
                        help="转换前前置增益（dB），默认 0；同输入同种子改此值可出两版对照")
    p_conv.add_argument("--block-size", type=int, default=4096,
                        help="分块处理的每块帧数（默认 4096）；任意块长输出应逐样本一致")
    p_conv.add_argument(
        "--window", default=None,
        help="统计/误差回查窗 '起:止'：裸数字为帧号，可加 s/ms 后缀，如 0:96000、1.0s:2.6s；"
             "默认整段。输出 WAV 始终全长度对齐",
    )
    p_conv.add_argument("--fft-size", type=int, default=None,
                        help="频段能量 FFT 帧长（2 的幂，默认按窗长自适应，上限 4096）")
    p_conv.add_argument("--save-error", action="store_true",
                        help="按统计窗另存每版误差信号为 16 位 WAV 供校听")
    p_conv.add_argument(
        "--error-gain-db", default="auto",
        help="误差校听增益 dB（如 72）；auto 表示把误差峰值放到约 -1 dBFS（上限 +90 dB），默认 auto",
    )
    p_conv.set_defaults(func=_cmd_convert)

    p_ver = sub.add_parser("verify", help="生成样片并自动核对跨块一致/相关性/削顶等性质")
    p_ver.add_argument("--workdir", default=None, help="自检工作目录（默认临时目录）")
    p_ver.add_argument("--fixture", default=None, help="复用已有样片而不是重新生成")
    p_ver.set_defaults(func=_cmd_verify)
    return parser


def _cmd_make_fixture(args: argparse.Namespace) -> int:
    sidecar = write_fixture(args.out, args.rate)
    sec = sidecar["sections"]
    print(f"已生成自检样片: {os.path.abspath(args.out)}")
    print(f"  格式: {args.rate} Hz / 24-bit / 立体声 / {sec['total_frames']} 帧 "
          f"({sec['total_frames'] / args.rate:.1f} s)")
    for name, s in sec.items():
        if isinstance(s, dict):
            print(f"  - {name:<10} 帧 [{s['start_frame']}, {s['end_frame']}) "
                  f"= {s['start_sec']:.2f}–{s['end_sec']:.2f} s  {s['description']}")
    print(f"  段表: {os.path.abspath(args.out)}.sections.json")
    print("下一步: python3 dither_wav.py verify")
    return 0


def _cmd_convert(args: argparse.Namespace) -> int:
    if args.block_size < 1:
        raise ValueError("--block-size 必须 >= 1")
    try:
        error_gain_spec: str | float = float(args.error_gain_db)
    except ValueError:
        if args.error_gain_db.lower() != "auto":
            raise ValueError("--error-gain-db 应为数字 dB 或 auto")
        error_gain_spec = "auto"

    os.makedirs(args.outdir, exist_ok=True)
    failed = 0

    for input_path in args.inputs:
        try:
            info = read_wav_info(input_path)
            window = parse_window(args.window, info.frames, info.sample_rate)
            stem = os.path.splitext(os.path.basename(input_path))[0]
            gtag = gain_tag(args.gain_db)
            window_is_full = window == (0, info.frames)
            win_tag = "" if window_is_full else f".w{window[0]}-{window[1]}"

            results = []
            for mode in args.modes:
                seed_part = f".s{args.seed}" if mode in ("tpdf", "efb") else ""
                out_name = f"{stem}.{mode}{seed_part}.{gtag}.wav"
                out_path = os.path.join(args.outdir, out_name)

                res = process_file(
                    input_path,
                    mode,
                    seed=args.seed,
                    gain_db=args.gain_db,
                    block_size=args.block_size,
                    window=window,
                    out_wav_path=out_path,
                    fft_size=args.fft_size,
                )

                if args.save_error:
                    peak_max = max(c["peak_code"] for c in res["channels_report"])
                    g_lin, g_db_actual, is_auto = resolve_error_gain(error_gain_spec, peak_max)
                    err_name = (
                        f"{stem}.{mode}{win_tag}.error.{gain_tag(g_db_actual)}.wav"
                    )
                    err_path = os.path.join(args.outdir, err_name)
                    err_info = render_error_wav(
                        input_path,
                        mode,
                        seed=args.seed,
                        gain_db=args.gain_db,
                        block_size=args.block_size,
                        window=window,
                        out_wav_path=err_path,
                        error_gain_spec=g_db_actual,  # 已解析的确定增益
                        peak_max_code=peak_max,
                    )
                    # 以实际解析值为准（固定增益时与传入一致）
                    err_info["gain_db"] = g_db_actual
                    err_info["gain_linear"] = g_lin
                    err_info["gain_auto"] = is_auto and isinstance(error_gain_spec, str)
                    res["error_audition"] = err_info

                results.append(res)

            report = build_report(
                input_path=input_path,
                info=info,
                args={
                    "modes": args.modes,
                    "seed": args.seed,
                    "gain_db": args.gain_db,
                    "block_size": args.block_size,
                },
                window=window,
                results=results,
            )
            json_path, txt_path = write_report_files(report, args.outdir, stem, args.gain_db)
            print(format_report_text(report))
            print(f"报告 JSON: {os.path.abspath(json_path)}")
            print(f"报告文本: {os.path.abspath(txt_path)}")
        except (WavError, ValueError, OSError) as exc:
            failed += 1
            print(f"错误: 处理 {input_path} 失败：{exc}", file=sys.stderr)

    if failed:
        print(f"共 {failed} 个输入处理失败。", file=sys.stderr)
        return 1
    return 0


def _cmd_verify(args: argparse.Namespace) -> int:
    return run_verify(workdir=args.workdir, fixture=args.fixture)


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        rc = args.func(args)
    except (WavError, ValueError, OSError) as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 2
    return rc if isinstance(rc, int) else 0


if __name__ == "__main__":
    raise SystemExit(main())
