"""oscbench 命令行：生成三枚输入的对比 WAV、报告、频谱图与试听页。

用法（在 osc_bench/ 目录下）：
    python3 -m oscbench.cli list
    python3 -m oscbench.cli write-inputs
    python3 -m oscbench.cli generate --all
    python3 -m oscbench.cli generate --preset fixed-high --chunk 2048
    python3 -m oscbench.cli generate --input inputs/02_up_sweep_boundary.json
    python3 -m oscbench.cli segment --preset sweep-boundary --start 48000 --length 24000
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from .controls import ControlError, Spec, control_summary, load_spec, spec_from_dict
from .presets import PRESETS, PRESET_BY_ID, preset_dict, write_inputs
from .report import analyze_spectra, render_html, render_markdown, write_segment_outputs
from .synth import render_chunks, render_full
from .viz import build_preset_svg, spectral_columns, write_peak_tracks_csv, write_spectrogram_png
from .wavio import WavWriter

PKG_ROOT = Path(__file__).resolve().parent.parent  # osc_bench/
DEFAULT_OUT = PKG_ROOT / "outputs"
DEFAULT_INPUTS = PKG_ROOT / "inputs"


def _load_spec(args: argparse.Namespace) -> Spec:
    if args.input:
        return load_spec(args.input)
    pid = args.preset or "fixed-high"
    return spec_from_dict(preset_dict(pid), source_path=f"preset:{pid}")


def cmd_list(_args: argparse.Namespace) -> int:
    for p in PRESETS:
        print(f"{p['id']:16s} {p['filename']:34s} {p['title']}")
    return 0


def cmd_write_inputs(args: argparse.Namespace) -> int:
    paths = write_inputs(args.dir)
    for p in paths:
        print("written", p)
    return 0


def _write_stream_pair(spec: Spec, out_dir: Path, chunk: int) -> dict[str, list[float]]:
    """用有状态分块渲染器逐块写两路 WAV，同时收集完整采样供分析。"""
    collected: dict[str, list[float]] = {}
    for mode, fname in (("naive", "naive.wav"), ("blep", "blep.wav")):
        samples: list[float] = []
        with WavWriter(out_dir / fname, spec.fs) as w:
            for block in render_chunks(spec, mode, chunk):
                w.write_samples(block)
                samples.extend(block)
        collected[mode] = samples
    return collected


def _write_gallery(out_root: Path, entries: list[dict[str, str]]) -> None:
    cards = []
    for e in entries:
        cards.append(
            f'<div class="card"><h3><a href="{e["dir"]}/report.html">{e["title"]}</a></h3>'
            f'<p>{e["about"]}</p>'
            f'<div class="players">'
            f'<a class="btn" href="{e["dir"]}/naive.wav">普通波形 naive.wav</a> '
            f'<a class="btn" href="{e["dir"]}/blep.wav">较少混叠 blep.wav</a> '
            f'<a class="btn" href="{e["dir"]}/preset.svg">频谱图 SVG</a> '
            f'<a class="btn" href="{e["dir"]}/report.md">报告 MD</a>'
            f"</div></div>"
        )
    page = f"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>振荡器混叠对比试听台</title>
<style>
body{{font-family:-apple-system,PingFang SC,Helvetica,Arial,sans-serif;background:#0d1117;color:#c9d1d9;margin:0;padding:32px;line-height:1.6}}
h1{{color:#f0f6fc}} .card{{background:#161b22;border:1px solid #30363d;border-radius:12px;padding:18px 22px;margin:18px 0}}
h3{{margin:0 0 8px}} h3 a{{color:#58a6ff;text-decoration:none}}
p{{color:#8b949e;margin:6px 0 14px}}
.btn{{display:inline-block;background:#21262d;border:1px solid #30363d;color:#c9d1d9;border-radius:8px;padding:6px 12px;margin:4px 8px 0 0;text-decoration:none;font-size:13px}}
.btn:hover{{border-color:#58a6ff;color:#58a6ff}}
</style></head><body>
<h1>音色组振荡器试听台 · 锯齿/方波混叠对比</h1>
<p>每枚输入都导出同控制序列的两路单声道 PCM WAV：<b>naive</b> 为普通波形，<b>blep</b> 为限制高频分量的较少混叠波形。
逐枚打开 <code>report.html</code> 可看频谱核对、绝对采样位置与频率刻度。可用 <code>python3 -m http.server 8000</code> 在本目录起服务后浏览器试听。</p>
{''.join(cards)}
</body></html>"""
    (out_root / "index.html").write_text(page, encoding="utf-8")


def cmd_generate(args: argparse.Namespace) -> int:
    out_root = Path(args.out)
    out_root.mkdir(parents=True, exist_ok=True)
    targets: list[Spec] = []
    if args.all:
        for p in PRESETS:
            targets.append(spec_from_dict(p["data"], source_path=f"preset:{p['id']}"))
    else:
        targets.append(_load_spec(args))

    gallery_entries: list[dict[str, str]] = []
    for spec in targets:
        slug = spec.name.replace("/", "_").replace(" ", "_")
        out_dir = out_root / slug
        out_dir.mkdir(parents=True, exist_ok=True)
        print(f"\n=== 生成 {spec.name} ({spec.waveform}, {spec.fs}Hz, {spec.n} 采样) -> {out_dir}")

        collected = _write_stream_pair(spec, out_dir, args.chunk)

        # 运行时一致性：流式分块拼接 vs 单次整段核心
        full_naive = render_full(spec, "naive")
        full_blep = render_full(spec, "blep")
        err_n = max(abs(a - b) for a, b in zip(collected["naive"], full_naive))
        err_b = max(abs(a - b) for a, b in zip(collected["blep"], full_blep))
        consistency = {
            "chunk": args.chunk,
            "naive_frames": len(collected["naive"]),
            "blep_frames": len(collected["blep"]),
            "naive_stream_max_abs_err": err_n,
            "blep_stream_max_abs_err": err_b,
            "naive_stream_match": "逐样本一致" if err_n == 0.0 else f"最大误差 {err_n:.2e}",
            "blep_stream_match": "逐样本一致" if err_b == 0.0 else f"最大误差 {err_b:.2e}（求和顺序差异）",
            "segment_match": "未执行段导出",
        }

        # 可视化资产
        naive_cols = spectral_columns(collected["naive"], spec.fs)
        blep_cols = spectral_columns(collected["blep"], spec.fs)
        naive_png = write_spectrogram_png(collected["naive"], spec.fs, out_dir / "spectrogram_naive.png")
        blep_png = write_spectrogram_png(collected["blep"], spec.fs, out_dir / "spectrogram_blep.png")
        write_peak_tracks_csv(out_dir / "peak_tracks.csv", spec, naive_cols, blep_cols)
        svg_text = build_preset_svg(spec, naive_png, blep_png, naive_cols, blep_cols)
        (out_dir / "preset.svg").write_text(svg_text, encoding="utf-8")

        analysis = analyze_spectra(spec, collected["naive"], collected["blep"])

        # 若输入自带 segment 或命令行指定段，额外导出中间段并核对
        if args.segment:
            s_str, l_str = args.segment.split(":")
            seg_start, seg_len = int(s_str), int(l_str)
            seg_res = write_segment_outputs(spec, seg_start, seg_len, out_dir, args.chunk)
            consistency["segment_match"] = (
                f"naive exact={seg_res['naive']['exact_match']}, "
                f"blep exact={seg_res['blep']['exact_match']} "
                f"(k=[{seg_start},{seg_start + seg_len}))"
            )
            print(f"  段导出核对: {consistency['segment_match']}")

        md = render_markdown(spec, analysis, consistency)
        (out_dir / "report.md").write_text(md, encoding="utf-8")
        (out_dir / "report.json").write_text(
            json.dumps(
                {"config": control_summary(spec), "analysis": analysis, "consistency": consistency},
                ensure_ascii=False, indent=2,
            ),
            encoding="utf-8",
        )
        html_text = render_html(spec, analysis, md, svg_text, consistency)
        (out_dir / "report.html").write_text(html_text, encoding="utf-8")

        s = analysis["summary"]
        print(f"  WAV: naive.wav / blep.wav ({spec.n} frames, chunk={args.chunk})")
        print(f"  流式一致性: naive {consistency['naive_stream_match']}; blep {consistency['blep_stream_match']}")
        if s.get("alias_comparison", True):
            print(
                f"  频谱核对: 折叠监视点 {s['watchlist_count']} 个, "
                f"中位衰减 {s['median_alias_attenuation_db']} dB, "
                f"普通强折叠峰 {s['naive_strong_alias_count']} -> BLEP {s['blep_strong_alias_count']}"
            )
        else:
            print(f"  频谱核对: 扫频边界演示预设（{s['snapshot_note'][:48]}…）；定量衰减见固定高音预设")
        print(f"  报告: {out_dir / 'report.html'}")
        gallery_entries.append({
            "dir": slug,
            "title": next((p["title"] for p in PRESETS if p["data"]["name"] == spec.name), spec.name),
            "about": spec.description,
        })

    if args.all or len(targets) > 1:
        _write_gallery(out_root, gallery_entries)
        print(f"\n试听台索引: {out_root / 'index.html'}")
    elif gallery_entries:
        # 单输入也在输出根写一个索引，方便打开
        _write_gallery(out_root, gallery_entries)
        print(f"试听台索引: {out_root / 'index.html'}")
    return 0


def cmd_segment(args: argparse.Namespace) -> int:
    if args.input:
        spec = load_spec(args.input)
    else:
        pid = args.preset or "sweep-boundary"
        spec = spec_from_dict(preset_dict(pid), source_path=f"preset:{pid}")
    out_dir = Path(args.out) if args.out else DEFAULT_OUT / f"segment-{spec.name}"
    res = write_segment_outputs(spec, args.start, args.length, out_dir, args.chunk)
    print(json.dumps(res, ensure_ascii=False, indent=2))
    print(f"段 WAV 与核对结果目录: {out_dir}")
    return 0 if res["naive"]["exact_match"] and res["blep"]["exact_match"] else 1


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="oscbench", description="离线振荡器混叠对比试听台")
    sub = ap.add_subparsers(dest="cmd", required=True)

    sub.add_parser("list", help="列出三枚内置输入").set_defaults(func=cmd_list)

    p_wi = sub.add_parser("write-inputs", help="把三枚内置输入写成 JSON 文件")
    p_wi.add_argument("--dir", default=str(DEFAULT_INPUTS))
    p_wi.set_defaults(func=cmd_write_inputs)

    p_g = sub.add_parser("generate", help="生成 WAV 与报告")
    src = p_g.add_mutually_exclusive_group()
    src.add_argument("--preset", choices=list(PRESET_BY_ID), help="内置输入 id")
    src.add_argument("--input", help="自定义控制 JSON 路径")
    p_g.add_argument("--all", action="store_true", help="生成全部三枚内置输入")
    p_g.add_argument("--out", default=str(DEFAULT_OUT), help="输出根目录")
    p_g.add_argument("--chunk", type=int, default=4096, help="分块写出/流式渲染块长（采样）")
    p_g.add_argument("--segment", help="额外导出中间段 START:LENGTH（绝对采样）")
    p_g.set_defaults(func=cmd_generate)

    p_s = sub.add_parser("segment", help="只导出中间段并与整段切片核对")
    p_s.add_argument("--preset", choices=list(PRESET_BY_ID))
    p_s.add_argument("--input")
    p_s.add_argument("--start", type=int, required=True)
    p_s.add_argument("--length", type=int, required=True)
    p_s.add_argument("--out")
    p_s.add_argument("--chunk", type=int, default=4096)
    p_s.set_defaults(func=cmd_segment)
    return ap


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except ControlError as exc:
        print(f"输入错误：{exc}", file=sys.stderr)
        return 2
    except (KeyError, FileNotFoundError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
