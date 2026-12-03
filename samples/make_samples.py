#!/usr/bin/env python3
"""生成两份可复现的核对小样（每份各产出 GIF 与 APNG 两个版本）。

小样一 ``sample_restore`` —— 局部帧结束后的恢复：
  f0 完整画布底景（画板/面板/圆形 logo）；
  f1 局部徽章，disposal=restore_previous（结束后还原 f0）；
  f2 局部红点，留驻；
  f3 局部绿色补丁，disposal=restore_background（结束后矩形清成透明，
     在底景上打出一个 24x24 的洞）；
  f4 洞里的蓝色小方块（局部、带透明边），留驻。
  关键核对点：f4 中清空洞内、蓝块外的像素必须是 (0,0,0,0)；洞外底景完好。

小样二 ``sample_alpha`` —— 半透明叠加 + 不等时长 + 零延时 + APNG SOURCE 替换：
  f0 不透明底（浅色底 + 蓝圆 + 红块），100ms；
  f1 半透明绿幕 OVER（APNG alpha=128），250ms；
  f2 半透明橙块 OVER（alpha=96），APNG 用 1/30 秒分数延迟 ≈33.333ms；
  f3 半透明紫块以 blend=SOURCE 整区替换（alpha=128 必须保留），延迟 0（触发固定规则→100ms）；
  f4 半透明白高光 OVER（alpha=64），120ms。
  GIF 版本用不透明等价配色呈现同样的分层与节奏（GIF 只有 1-bit 透明，无法表达
  半透明），其中 f3 延迟也是 0（百分秒 0 → 同一固定规则）。

运行：
    python3 samples/make_samples.py
产物在 ``samples/assets/``，并写 ``manifest.json`` 供 verify_samples.py 核对。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from animframe.apngcodec import write_apng  # noqa: E402
from animframe.gifcodec import write_gif  # noqa: E402
from animframe.model import Blend, Disposal  # noqa: E402

ASSETS = Path(__file__).resolve().parent / "assets"


# ---------------------------------------------------------------------------
# 极简光栅化：把画布坐标的图元绘制到「帧局部矩形」的 RGBA 缓冲上
# ---------------------------------------------------------------------------


def _blend_pixel(buf: bytearray, offset: int, color: tuple[int, int, int, int]) -> None:
    sr, sg, sb, sa = color
    if sa == 255:
        buf[offset : offset + 4] = bytes((sr, sg, sb, 255))
        return
    if sa == 0:
        return
    dr, dg, db, da = buf[offset : offset + 4]
    # 与 animframe.flatten 相同的量纲正确的 8-bit source-over 整数公式（生成侧独立书写）
    inv = 255 - sa
    denom = sa * 255 + da * inv
    if denom == 0:
        buf[offset : offset + 4] = b"\x00\x00\x00\x00"
        return
    oa = max(0, min(255, (denom + 127) // 255))
    buf[offset] = (sr * sa * 255 + dr * da * inv + denom // 2) // denom
    buf[offset + 1] = (sg * sa * 255 + dg * da * inv + denom // 2) // denom
    buf[offset + 2] = (sb * sa * 255 + db * da * inv + denom // 2) // denom
    buf[offset + 3] = oa


def render_region(region: tuple[int, int, int, int], paints: list[dict]) -> bytes:
    rx, ry, rw, rh = region
    buf = bytearray(rw * rh * 4)
    for p in paints:
        color = tuple(p["color"])  # type: ignore[arg-type]
        if p["type"] == "rect":
            x0 = max(p["x"], rx)
            y0 = max(p["y"], ry)
            x1 = min(p["x"] + p["w"], rx + rw)
            y1 = min(p["y"] + p["h"], ry + rh)
            for cy in range(y0, y1):
                for cx in range(x0, x1):
                    off = ((cy - ry) * rw + (cx - rx)) * 4
                    _blend_pixel(buf, off, color)
        elif p["type"] == "circle":
            ccx, ccy, rad = p["cx"], p["cy"], p["r"]
            x0 = max(ccx - rad, rx)
            y0 = max(ccy - rad, ry)
            x1 = min(ccx + rad + 1, rx + rw)
            y1 = min(ccy + rad + 1, ry + rh)
            r2 = rad * rad
            for cy in range(y0, y1):
                for cx in range(x0, x1):
                    if (cx - ccx) ** 2 + (cy - ccy) ** 2 <= r2:
                        off = ((cy - ry) * rw + (cx - rx)) * 4
                        _blend_pixel(buf, off, color)
        else:
            raise ValueError(f"未知图元类型 {p['type']}")
    return bytes(buf)


# ---------------------------------------------------------------------------
# 场景定义
# ---------------------------------------------------------------------------

RESTORE_W, RESTORE_H = 200, 140

RESTORE_FRAMES = [
    {
        "region": (0, 0, 200, 140),
        "gif_delay_cs": 10,
        "apng_delay": (10, 100),
        "disposal": Disposal.LEAVE,
        "blend": Blend.OVER,
        "paints": [
            {"type": "rect", "x": 16, "y": 16, "w": 168, "h": 108, "color": (64, 120, 190, 255)},
            {"type": "rect", "x": 28, "y": 28, "w": 144, "h": 84, "color": (110, 165, 225, 255)},
            {"type": "circle", "cx": 100, "cy": 72, "r": 16, "color": (255, 255, 255, 255)},
            {"type": "rect", "x": 94, "y": 66, "w": 5, "h": 5, "color": (40, 50, 80, 255)},
            {"type": "rect", "x": 102, "y": 66, "w": 5, "h": 5, "color": (40, 50, 80, 255)},
        ],
    },
    {
        "region": (56, 36, 88, 44),
        "gif_delay_cs": 10,
        "apng_delay": (10, 100),
        "disposal": Disposal.PREVIOUS,
        "blend": Blend.OVER,
        "paints": [
            {"type": "rect", "x": 60, "y": 40, "w": 80, "h": 36, "color": (255, 196, 0, 255)},
            {"type": "rect", "x": 70, "y": 52, "w": 60, "h": 12, "color": (120, 70, 0, 255)},
        ],
    },
    {
        "region": (92, 60, 16, 16),
        "gif_delay_cs": 10,
        "apng_delay": (10, 100),
        "disposal": Disposal.LEAVE,
        "blend": Blend.OVER,
        "paints": [
            {"type": "rect", "x": 96, "y": 64, "w": 8, "h": 8, "color": (220, 40, 40, 255)},
        ],
    },
    {
        "region": (88, 56, 24, 24),
        "gif_delay_cs": 10,
        "apng_delay": (10, 100),
        "disposal": Disposal.BACKGROUND,
        "blend": Blend.OVER,
        # 补丁比帧矩形小 1px，留下透明边距：该帧 GCE 带透明标志，
        # disposal=BACKGROUND 在所有主流解码器上都按「清成透明」执行。
        "paints": [
            {"type": "rect", "x": 89, "y": 57, "w": 22, "h": 22, "color": (60, 180, 90, 255)},
        ],
    },
    {
        "region": (92, 64, 20, 20),
        "gif_delay_cs": 10,
        "apng_delay": (10, 100),
        "disposal": Disposal.LEAVE,
        "blend": Blend.OVER,
        "paints": [
            {"type": "rect", "x": 94, "y": 66, "w": 16, "h": 16, "color": (40, 90, 220, 255)},
        ],
    },
]

ALPHA_W, ALPHA_H = 160, 120

# APNG 版：真正的半透明 + SOURCE 替换 + 分数/零延迟
ALPHA_APNG_FRAMES = [
    {
        "region": (0, 0, 160, 120),
        "delay": (10, 100),
        "disposal": Disposal.LEAVE,
        "blend": Blend.OVER,
        "paints": [
            {"type": "rect", "x": 0, "y": 0, "w": 160, "h": 120, "color": (235, 238, 245, 255)},
            {"type": "circle", "cx": 50, "cy": 60, "r": 28, "color": (40, 90, 200, 255)},
            {"type": "rect", "x": 10, "y": 10, "w": 30, "h": 20, "color": (220, 60, 60, 255)},
        ],
    },
    {
        "region": (30, 25, 100, 70),
        "delay": (25, 100),
        "disposal": Disposal.LEAVE,
        "blend": Blend.OVER,
        "paints": [
            {"type": "rect", "x": 30, "y": 25, "w": 100, "h": 70, "color": (0, 180, 80, 128)},
        ],
    },
    {
        "region": (70, 80, 60, 30),
        "delay": (1, 30),  # 1/30 s = 100/3 ms
        "disposal": Disposal.LEAVE,
        "blend": Blend.OVER,
        "paints": [
            {"type": "rect", "x": 70, "y": 80, "w": 60, "h": 30, "color": (255, 140, 0, 96)},
        ],
    },
    {
        "region": (0, 0, 40, 40),
        "delay": (0, 100),  # 零延时 -> 固定规则 100ms
        "disposal": Disposal.LEAVE,
        "blend": Blend.SOURCE,  # 整区替换：半透明紫色的 alpha 必须原样保留
        "paints": [
            {"type": "rect", "x": 0, "y": 0, "w": 40, "h": 40, "color": (150, 0, 200, 128)},
        ],
    },
    {
        "region": (60, 40, 80, 50),
        "delay": (12, 100),
        "disposal": Disposal.LEAVE,
        "blend": Blend.OVER,
        "paints": [
            {"type": "rect", "x": 60, "y": 40, "w": 80, "h": 50, "color": (255, 255, 255, 64)},
        ],
    },
]

# GIF 版：同样的结构与节奏，但半透明色换成不透明等价色（GIF 仅 1-bit 透明）
ALPHA_GIF_FRAMES = [
    {
        "region": (0, 0, 160, 120),
        "delay_cs": 10,
        "disposal": Disposal.LEAVE,
        "paints": [
            {"type": "rect", "x": 0, "y": 0, "w": 160, "h": 120, "color": (235, 238, 245, 255)},
            {"type": "circle", "cx": 50, "cy": 60, "r": 28, "color": (40, 90, 200, 255)},
            {"type": "rect", "x": 10, "y": 10, "w": 30, "h": 20, "color": (220, 60, 60, 255)},
        ],
    },
    {
        "region": (30, 25, 100, 70),
        "delay_cs": 25,
        "disposal": Disposal.LEAVE,
        "paints": [
            {"type": "rect", "x": 30, "y": 25, "w": 100, "h": 70, "color": (0, 170, 90, 255)},
        ],
    },
    {
        "region": (70, 80, 60, 30),
        "delay_cs": 4,
        "disposal": Disposal.LEAVE,
        "paints": [
            {"type": "rect", "x": 70, "y": 80, "w": 60, "h": 30, "color": (255, 140, 0, 255)},
        ],
    },
    {
        "region": (0, 0, 40, 40),
        "delay_cs": 0,  # 零延时 -> 固定规则 100ms
        "disposal": Disposal.LEAVE,
        "paints": [
            {"type": "rect", "x": 0, "y": 0, "w": 40, "h": 40, "color": (150, 0, 200, 255)},
        ],
    },
    {
        "region": (60, 40, 80, 50),
        "delay_cs": 12,
        "disposal": Disposal.LEAVE,
        "paints": [
            {"type": "rect", "x": 60, "y": 40, "w": 80, "h": 50, "color": (255, 255, 255, 255)},
        ],
    },
]


def _gif_wframe(spec: dict) -> dict:
    rx, ry, rw, rh = spec["region"]
    return {
        "x": rx,
        "y": ry,
        "w": rw,
        "h": rh,
        "rgba": render_region(spec["region"], spec["paints"]),
        "delay_cs": spec.get("delay_cs", spec.get("gif_delay_cs", 10)),
        "disposal": int(spec["disposal"]),  # 与 GIF 码数值一致
    }


def _apng_wframe(spec: dict) -> dict:
    rx, ry, rw, rh = spec["region"]
    num, den = spec["delay"]
    return {
        "x": rx,
        "y": ry,
        "w": rw,
        "h": rh,
        "rgba": render_region(spec["region"], spec["paints"]),
        "delay_num": num,
        "delay_den": den,
        "disposal": spec["disposal"],
        "blend": spec["blend"],
    }


def generate(assets_dir: Path = ASSETS) -> dict:
    assets_dir.mkdir(parents=True, exist_ok=True)
    manifest: dict = {"tool": "samples/make_samples.py", "assets": []}

    # 小样一：restore（GIF + APNG，同脚本同配色）
    restore_gif_frames = [_gif_wframe(s) for s in RESTORE_FRAMES]
    restore_apng_frames = [_apng_wframe({**s, "delay": s["apng_delay"]}) for s in RESTORE_FRAMES]
    write_gif(str(assets_dir / "sample_restore.gif"), RESTORE_W, RESTORE_H, restore_gif_frames, loop_count=0)
    write_apng(str(assets_dir / "sample_restore.apng"), RESTORE_W, RESTORE_H, restore_apng_frames, loop_count=0)

    manifest["assets"].append(
        {
            "name": "sample_restore",
            "file": "sample_restore.gif",
            "format": "gif",
            "width": RESTORE_W,
            "height": RESTORE_H,
            "frame_count": len(RESTORE_FRAMES),
            "timing_ms_exact": ["100", "100", "100", "100", "100"],
            "total_ms_exact": "500",
            "features": ["local_rect", "dispose_previous", "dispose_background_clear", "transparent_pixels"],
            "probes": [
                {"frame": 1, "x": 64, "y": 44, "rgba": [255, 196, 0, 255], "exact": True, "what": "f1 徽章黄色"},
                {"frame": 1, "x": 100, "y": 58, "rgba": [120, 70, 0, 255], "exact": True, "what": "f1 徽章标签"},
                {"frame": 2, "x": 100, "y": 68, "rgba": [220, 40, 40, 255], "exact": True, "what": "f2 红点（f1 已还原）"},
                {"frame": 3, "x": 100, "y": 68, "rgba": [60, 180, 90, 255], "exact": True, "what": "f3 绿色补丁显示中"},
                {"frame": 4, "x": 102, "y": 74, "rgba": [40, 90, 220, 255], "exact": True, "what": "f4 蓝方块"},
                {"frame": 4, "x": 90, "y": 58, "rgba": [0, 0, 0, 0], "exact": True, "what": "f3 背景恢复后清空洞内、f4 未覆盖处必须全透明"},
                {"frame": 4, "x": 93, "y": 65, "rgba": [0, 0, 0, 0], "exact": True, "what": "f4 局部帧内透明像素不填画布（仍在清空洞中）"},
                {"frame": 4, "x": 150, "y": 70, "rgba": [110, 165, 225, 255], "exact": True, "what": "清空洞外的 f0 面板完好"},
                {"frame": 4, "x": 20, "y": 120, "rgba": [64, 120, 190, 255], "exact": True, "what": "画板底色完好"},
                {"frame": 4, "x": 100, "y": 85, "rgba": [255, 255, 255, 255], "exact": True, "what": "清除矩形之外的白色 logo 保留"},
            ],
        }
    )
    manifest["assets"].append(
        {
            "name": "sample_restore",
            "file": "sample_restore.apng",
            "format": "apng",
            "width": RESTORE_W,
            "height": RESTORE_H,
            "frame_count": len(RESTORE_FRAMES),
            "timing_ms_exact": ["100", "100", "100", "100", "100"],
            "total_ms_exact": "500",
            "features": ["local_rect", "dispose_previous", "dispose_background_clear", "alpha"],
            "probes": [
                {"frame": 1, "x": 64, "y": 44, "rgba": [255, 196, 0, 255], "exact": True, "what": "f1 徽章黄色"},
                {"frame": 2, "x": 100, "y": 68, "rgba": [220, 40, 40, 255], "exact": True, "what": "f2 红点"},
                {"frame": 3, "x": 100, "y": 68, "rgba": [60, 180, 90, 255], "exact": True, "what": "f3 绿色补丁"},
                {"frame": 4, "x": 102, "y": 74, "rgba": [40, 90, 220, 255], "exact": True, "what": "f4 蓝方块"},
                {"frame": 4, "x": 90, "y": 58, "rgba": [0, 0, 0, 0], "exact": True, "what": "dispose=BACKGROUND 清成透明"},
                {"frame": 4, "x": 93, "y": 65, "rgba": [0, 0, 0, 0], "exact": True, "what": "局部帧透明像素不填充"},
                {"frame": 4, "x": 150, "y": 70, "rgba": [110, 165, 225, 255], "exact": True, "what": "洞外底景完好"},
                {"frame": 4, "x": 100, "y": 85, "rgba": [255, 255, 255, 255], "exact": True, "what": "清除范围外 logo 保留"},
            ],
        }
    )

    # 小样二：alpha / 不等时长
    write_gif(
        str(assets_dir / "sample_alpha.gif"), ALPHA_W, ALPHA_H,
        [_gif_wframe(s) for s in ALPHA_GIF_FRAMES], loop_count=0,
    )
    write_apng(
        str(assets_dir / "sample_alpha.apng"), ALPHA_W, ALPHA_H,
        [_apng_wframe(s) for s in ALPHA_APNG_FRAMES], loop_count=0,
    )

    manifest["assets"].append(
        {
            "name": "sample_alpha",
            "file": "sample_alpha.gif",
            "format": "gif",
            "width": ALPHA_W,
            "height": ALPHA_H,
            "frame_count": 5,
            "timing_ms_exact": ["100", "250", "40", "100", "120"],
            "total_ms_exact": "610",
            "note": "f3 原始 delay_cs=0，按固定规则记为 100ms；半透明在 GIF 版为不透明等价色",
            "features": ["unequal_durations", "zero_delay", "local_overlay", "binary_transparency"],
            "probes": [
                {"frame": 0, "x": 150, "y": 110, "rgba": [235, 238, 245, 255], "exact": True, "what": "f0 底"},
                {"frame": 0, "x": 25, "y": 20, "rgba": [220, 60, 60, 255], "exact": True, "what": "f0 红块"},
                {"frame": 1, "x": 120, "y": 60, "rgba": [0, 170, 90, 255], "exact": True, "what": "f1 绿色覆盖（GIF 不透明等价）"},
                {"frame": 2, "x": 100, "y": 100, "rgba": [255, 140, 0, 255], "exact": True, "what": "f2 橙色块"},
                {"frame": 3, "x": 20, "y": 20, "rgba": [150, 0, 200, 255], "exact": True, "what": "f3 紫块替换掉 f0 红块"},
                {"frame": 4, "x": 130, "y": 85, "rgba": [255, 255, 255, 255], "exact": True, "what": "f4 白色高光"},
            ],
        }
    )
    manifest["assets"].append(
        {
            "name": "sample_alpha",
            "file": "sample_alpha.apng",
            "format": "apng",
            "width": ALPHA_W,
            "height": ALPHA_H,
            "frame_count": 5,
            "timing_ms_exact": ["100", "250", "100/3", "100", "120"],
            "total_ms_exact": "1810/3",
            "note": "f2 delay=1/30s=100/3ms；f3 delay_num=0 触发零延时规则=100ms；f3 blend=SOURCE",
            "features": ["semi_transparent_over", "source_replace_alpha", "fractional_delay", "zero_delay", "unequal_durations"],
            "probes": [
                {"frame": 0, "x": 150, "y": 110, "rgba": [235, 238, 245, 255], "exact": True, "what": "f0 底"},
                {"frame": 0, "x": 50, "y": 60, "rgba": [40, 90, 200, 255], "exact": True, "what": "f0 蓝圆"},
                {"frame": 1, "x": 120, "y": 60, "blend_over": {"src": [0, 180, 80, 128], "dst": [235, 238, 245, 255]}, "tol": 2, "what": "f1 半透明绿 over 底"},
                {"frame": 1, "x": 50, "y": 60, "blend_over": {"src": [0, 180, 80, 128], "dst": [40, 90, 200, 255]}, "tol": 2, "what": "f1 半透明绿 over 蓝圆"},
                {"frame": 2, "x": 100, "y": 100, "blend_over": {"src": [255, 140, 0, 96], "dst": [235, 238, 245, 255]}, "tol": 2, "what": "f2 半透明橙 over 底"},
                {"frame": 3, "x": 20, "y": 20, "rgba": [150, 0, 200, 128], "exact": True, "what": "f3 SOURCE 替换：半透明 alpha 原样保留，红块被覆盖"},
                {"frame": 3, "x": 35, "y": 35, "rgba": [150, 0, 200, 128], "exact": True, "what": "f3 SOURCE 区域内像素"},
                {"frame": 4, "x": 130, "y": 85, "blend_over": {"src": [255, 255, 255, 64], "dst": [235, 238, 245, 255]}, "tol": 2, "what": "f4 半透明白 over 底（该点不在 f1/f2 范围内）"},
                {"frame": 4, "x": 70, "y": 100, "blend_over": {"src": [255, 140, 0, 96], "dst": [235, 238, 245, 255]}, "tol": 2, "what": "f4 输出中 f2 橙块仍留驻（LEAVE）"},
            ],
        }
    )

    manifest["verification"] = {
        "cross_loop": {
            "asset": "sample_restore.gif",
            "plays": 2,
            "png_count": 10,
            "round2_first_file": "0006.png",
            "round1_first_file": "0001.png",
            "boundary_ms_exact": "500",
        },
        "tail_partial": {
            "asset": "sample_alpha.apng",
            "start_ms": "570",
            "end_ms": None,
            "expect_png_count": 1,
            "expect_source_frame_number": 5,
            "expect_kept_ms_exact": "100/3",
            "expect_same_as_default_file": "0005.png",
        },
        "boundary_aligned": {
            "asset": "sample_alpha.apng",
            "start_ms": "1450/3",
            "expect_png_count": 1,
            "expect_kept_ms_exact": "120",
        },
        "end_midframe": {
            "asset": "sample_alpha.apng",
            "end_ms": "300",
            "expect_png_count": 2,
            "expect_durations_exact": ["100", "200"],
        },
    }

    (assets_dir / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    for a in manifest["assets"]:
        print(f"生成 {a['file']}  ({a['width']}x{a['height']}, {a['frame_count']} 帧)")
    print(f"清单: {assets_dir / 'manifest.json'}")
    return manifest


if __name__ == "__main__":
    generate()
