#!/usr/bin/env python3
"""clip_export — 按可见帧序号从 H.264 MP4 母版导出可独立播放的小片段。

规则（同一套规则决定每个片段的导出方式）：
  1. 帧号按显示顺序（presentation order）零基计数，区间 [start, end)，含起不含止。
  2. 仅当片段首帧是探测到的关键帧时，才“有资格”尝试流复制（-c copy）。
  3. 关键帧标记本身不足以证明片段能独立从首帧解码（open-GOP、标记与实际
     随机接入点不一致、B 帧重排导致多带帧等都可能发生）。因此流复制的产物
     必须通过 framemd5 全量对拍：解码出的帧数与每一帧都与源文件对应区间
     完全一致，且产物首包是关键帧。任一条件不满足则回退到重编码。
  4. 重编码只重编该片段：select='between(n,start,end-1)' 按显示顺序精确取帧，
     输出为 closed-GOP、首帧 IDR 的独立 MP4；用 PSNR + 帧数 + 首帧哈希核对。

本版范围：固定帧率（CFR）、单视频轨、H.264/MP4、无声样片；遇到其他轨道、
VFR 或非 H.264 编码直接报错，不做猜测。
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from fractions import Fraction
from pathlib import Path

# 重编码质量核对阈值。testsrc2 这类内容在 CRF18 下 PSNR 通常 > 45dB，
# 35dB 是保守下限：低于它说明取帧或编码出了问题，而不是正常的有损压缩。
PSNR_MIN_AVG = 35.0


class ClipExportError(Exception):
    """面向用户的错误，main() 只打印消息、不打 traceback。"""


# --------------------------------------------------------------------------- #
# ffmpeg / ffprobe 封装
# --------------------------------------------------------------------------- #

def _find_binary(name: str) -> str:
    path = shutil.which(name)
    if not path:
        raise ClipExportError(
            f"未找到 {name}，请先安装 ffmpeg 并确保 {name} 在 PATH 中。"
        )
    return path


def passthrough_args(ffmpeg: str) -> list[str]:
    """ffmpeg 9 移除了 -vsync，改用 -fps_mode passthrough；老版本回退 -vsync 0。"""
    help_text = subprocess.run(
        [ffmpeg, "-hide_banner", "-h", "long"],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    ).stdout
    if "-fps_mode" in help_text:
        return ["-fps_mode", "passthrough"]
    return ["-vsync", "0"]


def run(cmd: list[str], *, capture: bool = True) -> subprocess.CompletedProcess:
    """运行子进程；失败时带上命令与 stderr 摘要抛出。"""
    try:
        return subprocess.run(
            cmd,
            check=True,
            stdout=subprocess.PIPE if capture else None,
            stderr=subprocess.PIPE,
            text=True,
        )
    except FileNotFoundError as exc:
        raise ClipExportError(f"无法执行 {cmd[0]}：{exc}") from exc
    except subprocess.CalledProcessError as exc:
        tail = (exc.stderr or "").strip().splitlines()[-8:]
        raise ClipExportError(
            "命令执行失败：\n  %s\n%s" % (" ".join(cmd), "\n".join(tail))
        ) from exc


def ffprobe_json(ffprobe: str, path: Path, args: list[str]) -> dict:
    proc = run([ffprobe, "-v", "error", *args, "-of", "json", str(path)])
    try:
        return json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise ClipExportError(f"ffprobe 输出无法解析：{exc}") from exc


# --------------------------------------------------------------------------- #
# 源文件探测
# --------------------------------------------------------------------------- #

@dataclass
class SourceInfo:
    path: Path
    width: int
    height: int
    codec: str
    frame_rate: Fraction          # 显示帧率（r_frame_rate）
    nb_frames: int                # 显示顺序的总帧数
    duration: float
    keyframes: list[int]          # 关键帧的显示序号（零基）
    pict_types: list[str]         # 每帧的 pict_type，显示顺序


def probe_source(ffprobe: str, path: Path) -> SourceInfo:
    if not path.is_file():
        raise ClipExportError(f"源文件不存在：{path}")

    streams = ffprobe_json(ffprobe, path, ["-show_streams"]).get("streams", [])
    if len(streams) != 1:
        raise ClipExportError(
            f"本版只支持单视频轨样片，源文件含 {len(streams)} 个流：{path}"
        )
    st = streams[0]
    if st.get("codec_type") != "video":
        raise ClipExportError(f"唯一的流不是视频轨：{path}")
    codec = st.get("codec_name", "")
    if codec != "h264":
        raise ClipExportError(f"本版只支持 H.264，实际编码为 {codec or '未知'}：{path}")

    rate_txt = st.get("r_frame_rate")
    avg_txt = st.get("avg_frame_rate")
    if not rate_txt or rate_txt == "0/0":
        raise ClipExportError("无法探测帧率，拒绝按帧号导出。")
    rate = Fraction(rate_txt)
    if avg_txt and avg_txt != "0/0" and Fraction(avg_txt) != rate:
        raise ClipExportError(
            f"检测到可变帧率（r_frame_rate={rate_txt}, avg_frame_rate={avg_txt}），"
            "本版仅支持固定帧率。"
        )

    # 逐帧信息：显示顺序（ffprobe 的 frame 列表按解码输出顺序，即显示顺序）。
    frames = ffprobe_json(
        ffprobe,
        path,
        ["-select_streams", "v:0", "-show_frames",
         "-show_entries", "frame=key_frame,pict_type,best_effort_timestamp_time"],
    ).get("frames", [])
    if not frames:
        raise ClipExportError("源文件没有可解码的视频帧。")

    keyframes: list[int] = []
    pict_types: list[str] = []
    prev_t = None
    period = float(1 / rate)
    for idx, fr in enumerate(frames):
        if int(fr.get("key_frame", 0)) == 1:
            keyframes.append(idx)
        pict_types.append(fr.get("pict_type", "?"))
        t_txt = fr.get("best_effort_timestamp_time")
        if t_txt is not None:
            t = float(t_txt)
            if prev_t is not None and abs((t - prev_t) - period) > 1e-3:
                raise ClipExportError(
                    f"第 {idx} 帧时间戳间隔不是固定 {period:.6f}s，"
                    "检测到可变帧率，本版拒绝处理。"
                )
            prev_t = t

    if not keyframes:
        raise ClipExportError("未探测到任何关键帧，无法生成可独立播放的片段。")

    nb_frames = len(frames)
    # nb_frames 与容器声明交叉核对。
    declared = st.get("nb_frames")
    if declared and int(declared) != nb_frames:
        raise ClipExportError(
            f"容器声明帧数 {declared} 与实际解码帧数 {nb_frames} 不一致，拒绝处理。"
        )

    duration = nb_frames / float(rate)
    return SourceInfo(
        path=path.resolve(),
        width=int(st["width"]),
        height=int(st["height"]),
        codec=codec,
        frame_rate=rate,
        nb_frames=nb_frames,
        duration=duration,
        keyframes=keyframes,
        pict_types=pict_types,
    )


# --------------------------------------------------------------------------- #
# 清单校验（全部在打开任何输出之前完成）
# --------------------------------------------------------------------------- #

@dataclass
class ClipSpec:
    index: int
    name: str
    start: int
    end: int
    output: Path
    copy_eligible: bool = False
    reason: str = ""


@dataclass
class Validation:
    specs: list[ClipSpec] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)


def load_and_validate(manifest_path: Path, src: SourceInfo) -> Validation:
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise ClipExportError(f"片段清单不存在：{manifest_path}")
    except json.JSONDecodeError as exc:
        raise ClipExportError(f"片段清单不是合法 JSON：{exc}") from exc

    clips = data.get("clips")
    if not isinstance(clips, list) or not clips:
        raise ClipExportError("清单必须包含非空的 \"clips\" 数组。")

    base_dir = manifest_path.resolve().parent
    result = Validation()
    seen_outputs: dict[str, int] = {}

    for i, item in enumerate(clips):
        tag = f"第 {i} 项"
        if not isinstance(item, dict):
            result.errors.append(f"{tag}：条目必须是对象。")
            continue
        name = str(item.get("name", f"clip_{i}"))
        tag = f"片段 {name!r}（第 {i} 项）"

        out_txt = item.get("output")
        if not isinstance(out_txt, str) or not out_txt:
            result.errors.append(f"{tag}：缺少 output 路径。")
            continue
        out_path = (base_dir / out_txt).resolve()

        start, end = item.get("start"), item.get("end")
        if not isinstance(start, int) or not isinstance(end, int) \
                or isinstance(start, bool) or isinstance(end, bool):
            result.errors.append(f"{tag}：start/end 必须是整数帧号。")
            continue
        if start < 0 or end < 0:
            result.errors.append(f"{tag}：帧号不能为负（start={start}, end={end}）。")
            continue
        if end <= start:
            result.errors.append(
                f"{tag}：空范围 [start={start}, end={end})，区间必须含至少一帧。"
            )
            continue
        if end > src.nb_frames:
            result.errors.append(
                f"{tag}：end={end} 超出源总帧数 {src.nb_frames}（合法 end ≤ {src.nb_frames}）。"
            )
            continue
        if out_path == src.path:
            result.errors.append(f"{tag}：输出路径与源文件相同，拒绝覆盖母版：{out_path}")
            continue
        if out_path.exists():
            result.errors.append(f"{tag}：交付文件已存在，拒绝覆盖：{out_path}")
            continue
        key = str(out_path)
        if key in seen_outputs:
            result.errors.append(
                f"{tag}：输出名与第 {seen_outputs[key]} 项重复：{out_path}"
            )
            continue
        seen_outputs[key] = i

        eligible = start in set(src.keyframes)
        reason = (
            f"首帧 {start} 是关键帧" if eligible
            else f"首帧 {start} 不是关键帧（最近的前序关键帧为 "
                 f"{max((k for k in src.keyframes if k < start), default=None)}）"
        )
        result.specs.append(
            ClipSpec(i, name, start, end, out_path, eligible, reason)
        )

    return result


# --------------------------------------------------------------------------- #
# 解码哈希 / 帧数核对
# --------------------------------------------------------------------------- #

def framemd5(ffmpeg: str, path: Path) -> list[str]:
    """返回按显示顺序的每帧 MD5（framemd5 muxer 的最后一列）。"""
    proc = run([ffmpeg, "-hide_banner", "-loglevel", "error",
                "-i", str(path), "-an", "-f", "framemd5", "-"])
    hashes = []
    for line in proc.stdout.splitlines():
        if line.startswith("#") or not line.strip():
            continue
        parts = line.split(",")
        if len(parts) >= 5 and parts[0] in ("0", "1"):
            hashes.append(parts[-1].strip())
    if not hashes:
        raise ClipExportError(f"framemd5 没有取到任何帧：{path}")
    return hashes


def source_range_md5(ffmpeg: str, src: Path, start: int, end: int,
                     fps_args: list[str]) -> list[str]:
    """源文件 [start, end) 区间的逐帧哈希（select 按显示顺序取帧）。"""
    vf = f"select='between(n,{start},{end - 1})'"
    proc = run([ffmpeg, "-hide_banner", "-loglevel", "error",
                "-i", str(src), "-an", "-vf", vf, *fps_args,
                "-f", "framemd5", "-"])
    hashes = [
        line.split(",")[-1].strip()
        for line in proc.stdout.splitlines()
        if line.strip() and not line.startswith("#")
    ]
    if not hashes:
        raise ClipExportError("源区间 framemd5 为空。")
    return hashes


def count_frames_and_key0(ffprobe: str, path: Path) -> tuple[int, bool]:
    data = ffprobe_json(
        ffprobe, path,
        ["-select_streams", "v:0", "-show_frames",
         "-show_entries", "frame=key_frame"],
    )
    frames = data.get("frames", [])
    first_key = bool(frames) and int(frames[0].get("key_frame", 0)) == 1
    return len(frames), first_key


# --------------------------------------------------------------------------- #
# 两种导出方式
# --------------------------------------------------------------------------- #

def frame_time(src: SourceInfo, idx: int) -> str:
    """帧序号 -> ffmpeg -ss 时间字符串。

    idx / fps = idx * den / num，用 Fraction 精确计算后再转十进制，
    避免 1/30 这类帧率被二进制浮点截断到相邻帧。
    """
    t = Fraction(idx * src.frame_rate.denominator, src.frame_rate.numerator)
    return f"{float(t):.9f}"


def try_stream_copy(ffmpeg: str, ffprobe: str, src: SourceInfo,
                    spec: ClipSpec, tmp_path: Path, fps_args: list[str]) -> dict:
    """尝试流复制。返回核对报告；失败由调用方回退重编码。"""
    count = spec.end - spec.start
    # 输入侧精确定位 + 按帧截断；-copyts 关闭，让片段时间戳从 0 重新开始。
    cmd = [
        ffmpeg, "-hide_banner", "-loglevel", "error",
        "-ss", frame_time(src, spec.start),
        "-i", str(src.path),
        "-map", "0:v:0",
        "-frames:v", str(count),
        "-c", "copy",
        "-movflags", "+faststart",
        "-y", str(tmp_path),
    ]
    run(cmd)

    n, first_key = count_frames_and_key0(ffprobe, tmp_path)
    report: dict = {
        "decoded_frames": n,
        "first_packet_keyframe": first_key,
        "frame_hashes_match": False,
        "mismatch": None,
    }
    if n != count:
        report["mismatch"] = f"帧数 {n} ≠ 请求 {count}（流复制多带/少带了帧）"
        return report
    if not first_key:
        report["mismatch"] = "产物首帧不是关键帧，无法保证独立解码"
        return report

    ref = source_range_md5(ffmpeg, src.path, spec.start, spec.end, fps_args)
    got = framemd5(ffmpeg, tmp_path)
    if len(got) != len(ref):
        report["mismatch"] = f"framemd5 帧数 {len(got)} ≠ 源区间 {len(ref)}"
        return report
    diffs = [i for i, (a, b) in enumerate(zip(ref, got)) if a != b]
    if diffs:
        preview = ", ".join(str(d) for d in diffs[:5])
        report["mismatch"] = f"{len(diffs)} 帧解码内容与源不一致（首几个偏移：{preview}）"
        return report

    report["frame_hashes_match"] = True
    report["first_frame_md5"] = got[0]
    report["last_frame_md5"] = got[-1]
    return report


def reencode(ffmpeg: str, ffprobe: str, src: SourceInfo,
             spec: ClipSpec, tmp_path: Path, fps_args: list[str]) -> dict:
    """只重编 [start, end)：select 精确取帧，closed-GOP，首帧 IDR。"""
    vf = f"select='between(n,{spec.start},{spec.end - 1})'"
    cmd = [
        ffmpeg, "-hide_banner", "-loglevel", "error",
        "-i", str(src.path),
        "-an",
        "-vf", vf,
        *fps_args,
        "-c:v", "libx264",
        "-preset", "slow",
        "-crf", "18",
        "-pix_fmt", "yuv420p",
        # closed GOP、无 B 帧金字塔问题，保证首帧即随机接入点。
        "-x264-params", "keyint=250:min-keyint=250:scenecut=0:open-gop=0",
        "-movflags", "+faststart",
        "-y", str(tmp_path),
    ]
    run(cmd)

    count = spec.end - spec.start
    n, first_key = count_frames_and_key0(ffprobe, tmp_path)
    report: dict = {
        "decoded_frames": n,
        "first_packet_keyframe": first_key,
        "psnr_avg": None,
        "mismatch": None,
        "first_frame_md5": None,
        "last_frame_md5": None,
    }
    if n != count:
        report["mismatch"] = f"重编码帧数 {n} ≠ 请求 {count}"
        return report
    if not first_key:
        report["mismatch"] = "重编码产物首帧不是关键帧"
        return report

    # PSNR 全片核对（有损编码无法逐帧 MD5 相等，用信噪比兜底）。
    # 汇总行写到 stderr，形如：
    #   [Parsed_psnr_2 @ 0x..] PSNR y:49.58 u:47.95 v:48.70 average:49.11 min:.. max:..
    psnr_proc = subprocess.run(
        [ffmpeg, "-hide_banner", "-loglevel", "info",
         "-i", str(src.path),
         "-i", str(tmp_path),
         "-an",
         "-filter_complex",
         f"[0:v]select='between(n,{spec.start},{spec.end - 1})',"
         "setpts=PTS-STARTPTS[ref];[ref][1:v]psnr=f=-",
         "-f", "null", "-"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    stats_line = None
    for line in (psnr_proc.stderr or "").splitlines():
        if "PSNR" in line and "average" in line:
            stats_line = line.strip()
    if stats_line is None:
        report["mismatch"] = "PSNR 核对未产出统计信息"
        return report
    avg = None
    for token in stats_line.split():
        if token.startswith("average:"):
            try:
                avg = float(token.split(":", 1)[1])
            except ValueError:
                avg = None
            break
    report["psnr_avg"] = avg
    report["psnr_stats"] = stats_line
    if avg is None or avg < PSNR_MIN_AVG:
        report["mismatch"] = f"PSNR 平均值 {avg} 低于阈值 {PSNR_MIN_AVG}dB"
        return report

    got = framemd5(ffmpeg, tmp_path)
    report["first_frame_md5"] = got[0]
    report["last_frame_md5"] = got[-1]
    return report


# --------------------------------------------------------------------------- #
# 导出编排
# --------------------------------------------------------------------------- #

def export_all(ffmpeg: str, ffprobe: str, src: SourceInfo,
               specs: list[ClipSpec], manifest_out: Path) -> dict:
    if manifest_out.exists():
        raise ClipExportError(f"结果清单已存在，拒绝覆盖：{manifest_out}")
    manifest_out.parent.mkdir(parents=True, exist_ok=True)

    fps_args = passthrough_args(ffmpeg)
    results = []
    tmp_dir = Path(tempfile.mkdtemp(prefix="clip_export_", dir=manifest_out.parent))
    # 先占位结果清单的临时名：中途任一片段失败则整体中止，
    # 已落盘的交付文件与该临时清单一起清理，不留下“有交付无清单”的半成品状态。
    tmp_manifest = manifest_out.with_suffix(manifest_out.suffix + ".tmp")
    committed: list[Path] = []
    try:
        for spec in specs:
            spec.output.parent.mkdir(parents=True, exist_ok=True)
            tmp_path = tmp_dir / f".{spec.output.name}.tmp.mp4"
            entry: dict = {
                "name": spec.name,
                "output": str(spec.output),
                "requested_start": spec.start,
                "requested_end": spec.end,
                "requested_frame_count": spec.end - spec.start,
                "copy_eligible_by_keyframe": spec.copy_eligible,
                "keyframe_evaluation": spec.reason,
            }

            chosen = None
            if spec.copy_eligible:
                copy_report = try_stream_copy(
                    ffmpeg, ffprobe, src, spec, tmp_path, fps_args
                )
                entry["stream_copy_probe"] = copy_report
                if copy_report["frame_hashes_match"]:
                    chosen = "stream_copy"
                else:
                    tmp_path.unlink(missing_ok=True)
                    entry["fallback_reason"] = (
                        "关键帧标记未通过独立解码对拍："
                        + str(copy_report.get("mismatch"))
                    )
            else:
                entry["fallback_reason"] = (
                    "首帧不是关键帧，流复制无法从片段起点独立解码，直接重编码。"
                )

            if chosen is None:
                enc_report = reencode(
                    ffmpeg, ffprobe, src, spec, tmp_path, fps_args
                )
                entry["reencode_probe"] = enc_report
                if enc_report["mismatch"]:
                    raise ClipExportError(
                        f"片段 {spec.name!r} 重编码核对失败，已中止整批导出："
                        f"{enc_report['mismatch']}"
                    )
                chosen = "reencode"

            n, first_key = count_frames_and_key0(ffprobe, tmp_path)
            os.replace(tmp_path, spec.output)  # 核对通过后原子落盘
            committed.append(spec.output)
            probe_block = entry.get("stream_copy_probe") or entry.get("reencode_probe") or {}
            entry.update({
                "status": "ok",
                "method": chosen,
                "actual_start_frame": spec.start,
                "actual_end_frame_exclusive": spec.end,
                "actual_frame_count": n,
                "output_first_frame_is_keyframe": first_key,
                "first_frame_md5": probe_block.get("first_frame_md5"),
                "last_frame_md5": probe_block.get("last_frame_md5"),
            })
            results.append(entry)

        document = {
            "source": {
                "path": str(src.path),
                "codec": src.codec,
                "width": src.width,
                "height": src.height,
                "frame_rate": str(src.frame_rate),
                "total_frames": src.nb_frames,
                "duration_seconds": round(src.duration, 6),
            },
            "detected_keyframes": src.keyframes,
            "clips": results,
        }
        tmp_manifest.write_text(
            json.dumps(document, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        os.replace(tmp_manifest, manifest_out)
        return document
    except BaseException:
        # 任何失败（含 KeyboardInterrupt）：清掉已落盘交付与临时清单，保持原状。
        for p in committed:
            p.unlink(missing_ok=True)
        tmp_manifest.unlink(missing_ok=True)
        raise
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


# --------------------------------------------------------------------------- #
# 测试样片生成
# --------------------------------------------------------------------------- #

def make_sample(ffmpeg: str, args: argparse.Namespace) -> Path:
    out = Path(args.output).resolve()
    if out.exists():
        raise ClipExportError(f"目标样片已存在，拒绝覆盖：{out}")
    out.parent.mkdir(parents=True, exist_ok=True)
    # testsrc2 左上角自带可见帧号与时间码；-g 10 + -bf 2 制造含 B 帧的固定 GOP。
    cmd = [
        ffmpeg, "-hide_banner", "-loglevel", "error",
        "-f", "lavfi",
        "-i", f"testsrc2=size={args.size}:rate={args.rate}:duration={args.duration}",
        "-an",
        "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-g", str(args.gop), "-keyint_min", str(args.gop),
        "-bf", str(args.bframes), "-sc_threshold", "0",
        "-preset", "medium", "-crf", "16",
        "-movflags", "+faststart",
        "-y", str(out),
    ]
    run(cmd)
    return out


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #

def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="clip_export",
        description="按可见帧序号从 H.264 MP4 导出可独立播放的片段（流复制/重编码统一规则）。",
    )
    sub = p.add_subparsers(dest="command", required=True)

    p_probe = sub.add_parser("probe", help="探测关键帧与各片段的流复制资格，不写任何文件")
    p_probe.add_argument("source")
    p_probe.add_argument("--manifest", help="可选：片段清单；提供则同时给出每项资格判定")

    p_exp = sub.add_parser("export", help="按清单导出片段并写结果清单")
    p_exp.add_argument("source")
    p_exp.add_argument("manifest")
    p_exp.add_argument("--result", help="结果清单路径（默认 <manifest 同目录>/result_manifest.json）")
    p_exp.add_argument("--dry-run", action="store_true", help="只做校验与方式判定，不生成文件")

    p_mk = sub.add_parser("make-sample", help="生成带可见帧号、含 B 帧的 H.264 测试样片")
    p_mk.add_argument("output")
    p_mk.add_argument("--duration", default="1.2", help="时长（秒），默认 1.2")
    p_mk.add_argument("--rate", type=int, default=25)
    p_mk.add_argument("--gop", type=int, default=10, help="关键帧间隔（帧）")
    p_mk.add_argument("--bframes", type=int, default=2)
    p_mk.add_argument("--size", default="640x360")
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    ffmpeg = _find_binary("ffmpeg")
    ffprobe = _find_binary("ffprobe")

    try:
        if args.command == "make-sample":
            out = make_sample(ffmpeg, args)
            print(f"已生成测试样片：{out}")
            return 0

        src = probe_source(ffprobe, Path(args.source).resolve())
        print(
            f"源文件：{src.path}\n"
            f"  {src.width}x{src.height} {src.codec} {src.frame_rate}fps "
            f"共 {src.nb_frames} 帧（{src.duration:.3f}s）\n"
            f"  关键帧（显示序号）：{src.keyframes}\n"
            f"  帧类型序列：{''.join(src.pict_types)}"
        )

        if args.command == "probe":
            if args.manifest:
                v = load_and_validate(Path(args.manifest).resolve(), src)
                for s in v.specs:
                    flag = "可流复制" if s.copy_eligible else "需重编码"
                    print(f"  [{flag}] {s.name}: [{s.start},{s.end}) — {s.reason}")
                for e in v.errors:
                    print(f"  [校验错误] {e}", file=sys.stderr)
                if v.errors:
                    return 2
            return 0

        # export
        manifest_path = Path(args.manifest).resolve()
        v = load_and_validate(manifest_path, src)
        if v.errors:
            print("校验未通过，未打开任何输出：", file=sys.stderr)
            for e in v.errors:
                print(f"  - {e}", file=sys.stderr)
            return 2

        print("\n导出方式判定：")
        for s in v.specs:
            flag = "尝试流复制（须过 framemd5 对拍）" if s.copy_eligible else "重编码"
            print(f"  {s.name}: [{s.start},{s.end}) {s.end - s.start} 帧 -> {flag}")

        if args.dry_run:
            print("\n--dry-run：校验通过，未生成任何文件。")
            return 0

        result_path = Path(args.result).resolve() if args.result else \
            manifest_path.parent / "result_manifest.json"
        doc = export_all(ffmpeg, ffprobe, src, v.specs, result_path)

        print("\n导出结果：")
        for c in doc["clips"]:
            print(
                f"  ✓ {c['name']} [{c['actual_start_frame']},"
                f"{c['actual_end_frame_exclusive']}) "
                f"{c['actual_frame_count']} 帧  方式={c['method']}  -> {c['output']}"
            )
        print(f"\n结果清单：{result_path}")
        return 0

    except ClipExportError as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
