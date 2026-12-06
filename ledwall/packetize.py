"""把视频帧按布板图转包为逐帧原始 RGB 字节，并写出说明文件。

输出目录：
  frames/frame_000000.rgb ...  固定布局逐帧字节（每帧大小、顺序完全一致）
  manifest.json                仅在全部帧成功后原子写出，是“完整成品”的唯一标记
  stats.json                   逐板超限统计（成功时才写出）
  build_failed.json            失败位置说明；它存在时这堆输出不得被识别为完整成品
"""

import json
import os

from .ffmpeg import FFmpegError, RawFrameDecoder

BPP = 3
MANIFEST_NAME = "manifest.json"
FAILED_NAME = "build_failed.json"
STATS_NAME = "stats.json"
FRAMES_DIR = "frames"
FRAME_PATTERN = "frames/frame_{:06d}.rgb"


class BuildError(RuntimeError):
    def __init__(self, message, frame_index=None):
        super().__init__(message)
        self.frame_index = frame_index


def is_complete_output(out_dir):
    """成品判定：manifest 存在且没有失败标记。"""
    return (
        os.path.isfile(os.path.join(out_dir, MANIFEST_NAME))
        and not os.path.exists(os.path.join(out_dir, FAILED_NAME))
    )


def build_panel_tables(layout):
    """为每块板预计算字节顺序表。

    返回 {panel_id: [表项, ...]}，表项按板内字节序号 k 排列：
    (k, 墙x, 墙y, 源字节偏移, 原生u, 原生v)
    """
    tables = {}
    for panel in layout.panels:
        entries = []
        for k, lx, ly, u, v in panel.geom.pixel_order():
            src_off = ((panel.sy + v) * layout.source_width + (panel.sx + u)) * BPP
            entries.append((k, panel.x + lx, panel.y + ly, src_off, u, v))
        tables[panel.id] = entries
    return tables


def _chain_byte_plan(layout):
    """按 receiver_order 排链，算出每条链/每块板在帧 blob 中的字节区间。"""
    receiver_index = {name: i for i, name in enumerate(layout.receiver_order)}
    chain_receiver = {}
    for panel in layout.panels:
        chain_receiver.setdefault(panel.chain_id, panel.receiver)

    chain_order = sorted(
        chain_receiver, key=lambda cid: receiver_index[chain_receiver[cid]]
    )

    plan = []
    offset = 0
    for cid in chain_order:
        chain = layout.chains[cid]
        panels = sorted(
            (p for p in layout.panels if p.chain_id == cid),
            key=lambda p: p.chain_position,
        )
        panel_spans = []
        chain_start = offset
        for pos, panel in enumerate(panels, start=1):
            size = panel.geom.pixel_count * BPP
            panel_spans.append({
                "panel_id": panel.id,
                "chain_position": panel.chain_position,
                "order_in_chain": pos,
                "byte_offset_in_chain": offset - chain_start,
                "frame_byte_offset": offset,
                "byte_length": size,
                "pixel_count": panel.geom.pixel_count,
            })
            offset += size
        plan.append({
            "chain_id": cid,
            "receiver": chain_receiver[cid],
            "brightness_max": chain.brightness_max,
            "color_order": chain.color_order,
            "frame_byte_offset": chain_start,
            "frame_byte_length": offset - chain_start,
            "pixel_count": (offset - chain_start) // BPP,
            "panels": panel_spans,
        })
    return plan, offset


def build(video_path, layout, out_dir, max_frames=None):
    """执行转包。成功返回 manifest 字典；失败写 build_failed.json 并抛 BuildError。"""
    os.makedirs(os.path.join(out_dir, FRAMES_DIR), exist_ok=True)
    # 任何旧的成品/失败标记先清掉，避免歧义；旧帧文件也清空，
    # 防止缩短素材或 --max-frames 后上一轮的残留帧被误算进本次成品
    for name in (MANIFEST_NAME, FAILED_NAME, STATS_NAME):
        p = os.path.join(out_dir, name)
        if os.path.exists(p):
            os.remove(p)
    frames_dir = os.path.join(out_dir, FRAMES_DIR)
    for stale in os.listdir(frames_dir):
        if stale.endswith(".rgb"):
            os.remove(os.path.join(frames_dir, stale))

    tables = build_panel_tables(layout)
    plan, frame_blob_size = _chain_byte_plan(layout)

    stats = {
        "per_panel": {p.id: {"frames_over_max": 0, "pixels_over_max": 0,
                             "channels_clipped": 0} for p in layout.panels},
        "frames": {},
    }

    def fail(message, frame_index=None):
        record = {
            "failed": True,
            "frame_index": frame_index,
            "frame_number": None if frame_index is None else frame_index + 1,
            "error": message,
        }
        with open(os.path.join(out_dir, FAILED_NAME), "w", encoding="utf-8") as f:
            json.dump(record, f, ensure_ascii=False, indent=2)
        raise BuildError(message, frame_index)

    decoder = None
    frame_count = 0
    try:
        try:
            decoder = RawFrameDecoder(video_path)
        except FFmpegError as exc:
            fail(str(exc), 0)

        if (decoder.width, decoder.height) != (layout.source_width, layout.source_height):
            fail(
                f"解码帧尺寸 {decoder.width}x{decoder.height} 与布板图声明的素材尺寸 "
                f"{layout.source_width}x{layout.source_height} 不一致",
                0,
            )

        while True:
            try:
                result = decoder.read_frame()
            except FFmpegError as exc:
                fail(str(exc), decoder.frame_index)
            if result is None:
                break
            idx, frame = result

            if max_frames is not None and idx >= max_frames:
                break

            blob = bytearray(frame_blob_size)
            frame_stats = {}

            for seg in plan:
                cap = seg["brightness_max"]
                grb = seg["color_order"] == "GRB"
                for span in seg["panels"]:
                    pid = span["panel_id"]
                    over_pixels = 0
                    clipped_channels = 0
                    for k, wx, wy, src_off, u, v in tables[pid]:
                        r, g, b = frame[src_off], frame[src_off + 1], frame[src_off + 2]
                        over_here = False
                        if r > cap:
                            r = cap
                            clipped_channels += 1
                            over_here = True
                        if g > cap:
                            g = cap
                            clipped_channels += 1
                            over_here = True
                        if b > cap:
                            b = cap
                            clipped_channels += 1
                            over_here = True
                        if over_here:
                            over_pixels += 1
                        out = (g, r, b) if grb else (r, g, b)
                        dst = span["frame_byte_offset"] + k * BPP
                        blob[dst] = out[0]
                        blob[dst + 1] = out[1]
                        blob[dst + 2] = out[2]
                    if over_pixels:
                        ps = stats["per_panel"][pid]
                        ps["frames_over_max"] += 1
                        ps["pixels_over_max"] += over_pixels
                        ps["channels_clipped"] += clipped_channels
                        frame_stats[pid] = {"pixels_over_max": over_pixels}

            if frame_stats:
                stats["frames"][str(idx)] = frame_stats

            out_path = os.path.join(out_dir, FRAME_PATTERN.format(idx))
            with open(out_path, "wb") as f:
                f.write(blob)
            frame_count = idx + 1

    except BuildError:
        raise
    except OSError as exc:
        fail(f"写出第 {frame_count} 帧时磁盘出错：{exc}", frame_count)
    finally:
        if decoder is not None:
            decoder.close()

    if frame_count == 0:
        fail("素材没有解码出任何帧", 0)

    fps = decoder.info["fps"]
    manifest = {
        "format": "ledwall-rgb-frames",
        "format_version": 1,
        "frame_count": frame_count,
        "frame_file_pattern": FRAME_PATTERN,
        "frame_byte_length": frame_blob_size,
        "bytes_per_pixel": BPP,
        "fps": fps,
        "fps_num": decoder.info["fps_num"],
        "fps_den": decoder.info["fps_den"],
        "source": {
            "width": layout.source_width,
            "height": layout.source_height,
            "video": os.path.abspath(video_path),
        },
        "wall": {"width": layout.wall_width, "height": layout.wall_height},
        "chains": [
            {
                "id": seg["chain_id"],
                "receiver": seg["receiver"],
                "brightness_max": seg["brightness_max"],
                "color_order": seg["color_order"],
                "frame_byte_offset": seg["frame_byte_offset"],
                "frame_byte_length": seg["frame_byte_length"],
                "pixel_count": seg["pixel_count"],
            }
            for seg in plan
        ],
        "receivers": [
            {
                "name": seg["receiver"],
                "chain": seg["chain_id"],
                "frame_byte_offset": seg["frame_byte_offset"],
                "frame_byte_length": seg["frame_byte_length"],
                "panel_order": seg["panels"],
            }
            for seg in plan
        ],
        "panels": [p.to_manifest() for p in layout.ordered_panels],
        "warnings": layout.warnings,
    }

    # stats 与 manifest 都在全部帧落盘后才写出；manifest 原子替换，是成品标记
    with open(os.path.join(out_dir, STATS_NAME), "w", encoding="utf-8") as f:
        json.dump(stats, f, ensure_ascii=False, indent=2)

    tmp = os.path.join(out_dir, MANIFEST_NAME + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    os.replace(tmp, os.path.join(out_dir, MANIFEST_NAME))
    return manifest
