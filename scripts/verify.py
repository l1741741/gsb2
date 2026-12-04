#!/usr/bin/env python3
"""对仓库自带样本执行端到端核验，输出逐项 PASS/FAIL。

核验内容（对应任务要求 5）：
1. 不同位深/声道样本可由生成器复现，且切段音频与源对应区间**逐字节一致**；
2. 前后余量跨出文件时按实际可用范围裁切（切点贴边、报告标记裁切）；
3. 核心区边界在输出坐标中正确（含左闭右开、结束边界标记不写入）；
4. 切段后迁移的 cue 标记仍指向与源文件**相同的声音帧**，名称按 ID 不错配。

用法：

    python3 scripts/verify.py

退出码 0 表示全部通过。
"""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT))

from wavcut.cutter import run_cut  # noqa: E402
from wavcut.riff import read_wav_info  # noqa: E402
from wavcut.samplegen import generate_standard_fixtures, standard_fixture_specs, build_fixture_wav  # noqa: E402

CHECKS: list[tuple[str, bool, str]] = []


def check(title: str, ok: bool, detail: str = "") -> None:
    CHECKS.append((title, bool(ok), detail))
    print(f"[{'PASS' if ok else 'FAIL'}] {title}" + (f" — {detail}" if detail else ""))


def data_payload(path: Path) -> bytes:
    wav = read_wav_info(path)
    with open(path, "rb") as f:
        f.seek(wav.data_offset)
        return f.read(wav.data_size)


def frame_bytes(path: Path, frame: int) -> bytes:
    wav = read_wav_info(path)
    with open(path, "rb") as f:
        f.seek(wav.data_offset + frame * wav.block_align)
        return f.read(wav.block_align)


def main() -> int:
    samples_dir = REPO_ROOT / "samples"

    # 0. 样本存在且可由生成器确定性复现（逐字节）
    specs = standard_fixture_specs()
    if not all((samples_dir / s.filename).exists() for s in specs):
        print("samples/ 不完整，先运行生成器 ...")
        generate_standard_fixtures(samples_dir)
    repro_ok = all(
        (samples_dir / s.filename).read_bytes() == build_fixture_wav(s) for s in specs
    )
    check("四种位深/声道样本可生成且重复生成逐字节一致", repro_ok,
          ", ".join(s.filename for s in specs))

    manifest = samples_dir / "manifest.example.csv"
    with tempfile.TemporaryDirectory(prefix="wavcut-verify-") as td:
        out_dir = Path(td) / "out"
        report = run_cut(manifest, out_dir)
        check("示例清单 6 段全部切割完成", report["segment_count"] == 6,
              f"{report['segment_count']} 段")

        byte_ok = True
        marker_ok = True
        marker_name_ok = True
        clip_ok = True
        core_ok = True

        for seg in report["segments"]:
            name = seg["name"]
            src = Path(seg["source"]["path"])
            out_path = Path(seg["output_path"])
            cut = seg["actual_cut"]
            core = seg["core"]

            # 1) 逐字节一致：输出 data == 源 [cut_start, cut_end) 原始字节
            src_wav = read_wav_info(src)
            with open(src, "rb") as f:
                f.seek(src_wav.data_offset + cut["start_source_sample"] * src_wav.block_align)
                expected = f.read(
                    (cut["end_source_sample_exclusive"] - cut["start_source_sample"])
                    * src_wav.block_align
                )
            if data_payload(out_path) != expected:
                byte_ok = False
                print(f"  字节不一致: {name}")

            # 2) 余量裁切标志与实际切点一致
            if cut["margin_before_clipped_to_file_edge"]:
                if cut["start_source_sample"] != 0:
                    clip_ok = False
                    print(f"  前余量声称裁切但切点非 0: {name}")
            if cut["margin_after_clipped_to_file_edge"]:
                if cut["end_source_sample_exclusive"] != seg["source"]["total_frames"]:
                    clip_ok = False
                    print(f"  后余量声称裁切但切点未到文件尾: {name}")

            # 3) 核心区输出坐标 = 核心源坐标 - 实际切点
            if core["start_output_sample"] != core["start_source_sample"] - cut["start_source_sample"]:
                core_ok = False
            if core["end_output_sample_exclusive"] != core["end_source_sample_exclusive"] - cut["start_source_sample"]:
                core_ok = False
            if not (0 <= core["start_output_sample"] < core["end_output_sample_exclusive"] <= cut["output_frames"]):
                core_ok = False

            # 4) 标记声音对齐 + 输出 cue/labl 名称按 ID 匹配
            out_wav = read_wav_info(out_path)
            out_by_id = {c.cue_id: c for c in out_wav.cues}
            for m in seg["markers_included"]:
                if frame_bytes(out_path, m["output_sample"]) != frame_bytes(src, m["source_sample"]):
                    marker_ok = False
                    print(f"  标记声音错位: {name} cue {m['cue_id']}")
                cue = out_by_id.get(m["cue_id"])
                if cue is None or cue.sample_offset != m["output_sample"]:
                    marker_name_ok = False
                    print(f"  输出 cue 位置/ID 缺失: {name} cue {m['cue_id']}")
                if cue is not None and cue.name != m["name"]:
                    marker_name_ok = False
                    print(f"  名称错配: {name} cue {m['cue_id']} "
                          f"报告={m['name']!r} 输出={cue.name!r}")
            # 结束边界标记不得写入：任何输出 cue 的坐标必须 < output_frames
            if any(c.sample_offset >= cut["output_frames"] for c in out_wav.cues):
                marker_name_ok = False
                print(f"  结束边界标记被写入: {name}")

        check("取样音频与源区间逐字节一致（含 16/24-bit、单/立体声）", byte_ok)
        check("余量越界按实际可用范围裁切且报告一致", clip_ok)
        check("核心区边界与输出坐标换算正确（左闭右开）", core_ok)
        check("切段后 cue 标记仍指向相同声音帧", marker_ok)
        check("cue ID 与名称对应正确、结束边界标记不写入", marker_name_ok)

        # 报告文件本身
        check("外部清单 JSON/CSV 已写出",
              (out_dir / "segments_report.json").exists()
              and (out_dir / "segments_report.csv").exists())

    failed = [t for t, ok, _ in CHECKS if not ok]
    print("\n" + "=" * 60)
    if failed:
        print(f"验证未通过：{len(failed)} 项失败 -> {failed}")
        return 1
    print(f"全部 {len(CHECKS)} 项核验通过。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
