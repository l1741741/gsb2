"""生成校样专用合成样图与开箱即用的演示作业。

设计目标(对应任务第 6 条):
- 一张奇数宽/高图(121x99), 含触到最后一列/最后一行的边框与特征;
- 一块中灰面板上放“Y 相同、Cb/Cr 不同”的 1px 细竖线与细横线,
  分别暴露 4:2:2/4:2:0 在水平/垂直方向的色度损失;
- 浅底广告区放红字 SALE、红蓝细线和一块无色(中性灰) 1x 点阵细字;
- 一组只差 1 像素起点的等大裁框, 跨过同一条色度线, 用于核对
  “整张编码后局部读取”与“裁切后单独编码”两种交付方式;
- 另出一张偶数尺寸小图、一个损坏 PNG、一个缺失路径,
  供多图作业与坏输入清单验证。

所有坐标都是原图(PNG)像素坐标, 0-based, 闭区间语义在框定义里用
x,y,w,h(半开切片)表达; 作业 JSON 由同一套布局常量生成, 保证框对齐特征。
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from .color import rgb_to_ycbcr, ycbcr_target_to_rgb
from .font5x7 import draw_text

# ---- 奇数主图布局常量 -------------------------------------------------
ODD_W, ODD_H = 121, 99  # 两者皆奇
EVEN_W, EVEN_H = 64, 48  # 偶数对照图

BG = (238, 238, 238)        # 浅广告底
BORDER = (70, 70, 70)       # 触及四边的中性边框
PANEL = (128, 128, 128)     # 等亮异色线条的中灰面板
RED_AD = (215, 30, 45)      # 广告红字
BLUE_AD = (25, 64, 214)     # 广告蓝线
GRAY_TEXT = (96, 96, 96)     # 无色细字(中性, Cb=Cr=128)

# (名称, Y, Cb, Cr) —— Y 固定 128, 只改两路色度; 转换后裁剪到合法色域。
CHROMA_TARGETS: list[tuple[str, int, int, int]] = [
    ("red", 128, 96, 200),
    ("orange", 128, 112, 216),
    ("green", 128, 88, 88),
    ("cyan", 128, 200, 96),
    ("blue", 128, 200, 128),
    ("magenta", 128, 200, 200),
]

VX = [12, 20, 28, 36, 44, 52]          # 六条等亮异色竖线的 x
VY0, VY1 = 10, 26                       # 竖线 y 范围(含)
HY = [29, 31, 33, 35, 37, 39]          # 六条等亮异色横线的 y
HX0, HX1 = 12, 52                       # 横线 x 范围(含)

CHROMA_COLORS: list[tuple[int, int, int]] = [
    ycbcr_target_to_rgb(y, cb, cr) for _, y, cb, cr in CHROMA_TARGETS
]


def _blank(w: int, h: int, color: tuple[int, int, int]) -> np.ndarray:
    return np.full((h, w, 3), color, dtype=np.uint8)


def _frame(canvas: np.ndarray, color: tuple[int, int, int]) -> None:
    """画 1px 边框, 特意落在第 0 行/列与最后一行/列(奇数尺寸检查用)。"""
    h, w, _ = canvas.shape
    canvas[0, :, :] = color
    canvas[h - 1, :, :] = color
    canvas[:, 0, :] = color
    canvas[:, w - 1, :] = color


def _build_odd() -> tuple[np.ndarray, list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    """返回 (图像数组, boxes, lines, legend)。"""
    c = _blank(ODD_W, ODD_H, BG)
    _frame(c, BORDER)

    # 中灰色度测试面板: 切片 [6:42, 6:116] => x,y 6..40/115
    c[6:42, 6:116, :] = PANEL

    legend: list[dict[str, Any]] = []
    for i, ((name, y, cb, cr), rgb) in enumerate(zip(CHROMA_TARGETS, CHROMA_COLORS)):
        # 细竖线(1px 宽), 方向上的色度损失主要来自水平子采样
        c[VY0 : VY1 + 1, VX[i], :] = rgb
        # 细横线(1px 高), 方向上的色度损失主要来自垂直子采样
        c[HY[i], HX0 : HX1 + 1, :] = rgb
        actual_y = float(rgb_to_ycbcr(np.array([[rgb]], dtype=np.float64))[0, 0, 0])
        legend.append(
            {
                "index": i,
                "name": name,
                "rgb": list(rgb),
                "target_ycbcr": [y, cb, cr],
                "recomputed_Y": round(actual_y, 2),
                "vertical_line_x": VX[i],
                "horizontal_line_y": HY[i],
            }
        )

    # ---- 浅底广告区: 红字 + 蓝线 + 无色灰字 ----
    draw_text(c, "SALE", 10, 48, RED_AD, scale=2)       # 红字(2x 点阵, 笔画仍硬边)
    c[48:63, 64, :] = RED_AD                            # 红色细竖规则线
    c[68, 10:111, :] = BLUE_AD                          # 蓝色 1px 横线
    c[72, 10:111, :] = BLUE_AD
    c[80:82, 10:71, :] = BLUE_AD                        # 蓝色 2px 横线
    c[46:93, 96, :] = BLUE_AD                           # 蓝色 1px 竖线
    draw_text(c, "GRAY 420", 10, 86, GRAY_TEXT, scale=1)  # 无色细字(每像素一个字素点)

    # ---- 右下角贴边特征: 保证 edge_br 框里有最后一列/行附近的彩色边缘 ----
    c[84:97, 110, :] = CHROMA_COLORS[4]                 # 蓝色系竖线 x=110
    c[94, 60:117, :] = CHROMA_COLORS[5]                 # 品红系横线 y=94

    boxes: list[dict[str, Any]] = []

    def box(name: str, x: int, y: int, w: int, h: int) -> None:
        boxes.append({"name": name, "x": x, "y": y, "w": w, "h": h})

    # 贴边框: 右下框恰好覆盖 x 105..120 / y 83..98(含最后一列、最后一行)
    box("edge_br", ODD_W - 16, ODD_H - 16, 16, 16)
    box("edge_tr", ODD_W - 16, 0, 16, 16)               # 右上贴边(含顶/右边框)
    box("chroma_v_overview", 8, 8, 50, 20)              # 六条等亮竖线总览
    box("chroma_h_overview", 8, 27, 50, 15)            # 六条等亮横线总览

    # 跨同一条红色竖线(x=12)的 4 个等大框, 起点 x 只差 1px
    for k in range(4):
        box(f"vshift_{k}", 9 + k, 8, 14, 14)

    # 跨同一条绿色横线(y=33)的 4 个等大框, 起点 y 只差 1px
    for k in range(4):
        box(f"hshift_{k}", 10, 30 + k, 44, 12)

    box("ad_sale_redtext", 8, 46, 60, 18)
    box("ad_blue_lines", 8, 66, 108, 18)
    box("gray_thin_text", 8, 84, 52, 12)

    lines: list[dict[str, Any]] = []
    # 每个 vshift 框里都放一条穿过红线的垂直像素线(本地 at 随起点变化)
    for k in range(4):
        lines.append(
            {
                "name": f"line_v_red_vshift{k}",
                "box": f"vshift_{k}",
                "orient": "v",
                "at": 3 - k,  # x=12 在各框内的本地列
            }
        )
    lines.append({"name": "line_h_cross_vlines", "box": "vshift_0", "orient": "h", "at": 4})
    # 每个 hshift 框里放一条穿过 y=33 绿线的水平像素线
    for k in range(4):
        lines.append(
            {
                "name": f"line_h_green_hshift{k}",
                "box": f"hshift_{k}",
                "orient": "h",
                "at": 3 - k,  # y=33 在各框内的本地行
            }
        )
    lines.append({"name": "line_h_graytext", "box": "gray_thin_text", "orient": "h", "at": 4})
    lines.append({"name": "line_h_sale", "box": "ad_sale_redtext", "orient": "h", "at": 9})
    lines.append({"name": "line_v_blueline", "box": "ad_blue_lines", "orient": "v", "at": 88})

    return c, boxes, lines, legend


def _build_even() -> tuple[np.ndarray, list[dict[str, Any]], list[dict[str, Any]]]:
    """偶数尺寸对照图 64x48, 布局更紧凑。"""
    c = _blank(EVEN_W, EVEN_H, BG)
    _frame(c, BORDER)
    c[4:21, 4:60, :] = PANEL  # 面板 x4..59 y4..20

    vx = [8, 14, 20, 26, 32, 38]
    for i, x in enumerate(vx):
        c[7:16, x, :] = CHROMA_COLORS[i]
    hy = [23, 25, 27, 29]
    for i, y in enumerate(hy):
        c[y, 8:41, :] = CHROMA_COLORS[i]

    draw_text(c, "SALE", 6, 33, RED_AD, scale=1)
    draw_text(c, "OK", 34, 34, GRAY_TEXT, scale=1)
    c[22:45, 52, :] = BLUE_AD
    c[42, 6:59, :] = BLUE_AD

    boxes = [
        {"name": "even_edge_br", "x": 48, "y": 32, "w": 16, "h": 16},
        {"name": "even_chroma_v", "x": 6, "y": 5, "w": 40, "h": 16},
        {"name": "even_chroma_h", "x": 6, "y": 22, "w": 40, "h": 12},
        {"name": "even_vshift_0", "x": 6, "y": 6, "w": 12, "h": 12},
        {"name": "even_vshift_1", "x": 7, "y": 6, "w": 12, "h": 12},
    ]
    lines = [
        {"name": "even_line_v_red", "box": "even_vshift_0", "orient": "v", "at": 2},
        {"name": "even_line_h_first", "box": "even_chroma_h", "orient": "h", "at": 1},
    ]
    return c, boxes, lines


def build_demo_job(out_dir: str | Path = "samples") -> dict[str, Any]:
    """生成两张样图、坏输入占位文件和 job.demo.json, 返回作业字典。"""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)

    odd, odd_boxes, odd_lines, legend = _build_odd()
    even, even_boxes, even_lines = _build_even()

    odd_png = out / "chart_odd_121x99.png"
    even_png = out / "chart_even_64x48.png"
    Image.fromarray(odd, "RGB").save(odd_png, format="PNG")
    Image.fromarray(even, "RGB").save(even_png, format="PNG")

    # 故意写一个内容不是图片的 .png, 用于验证坏输入在清单中被明确标出
    broken = out / "broken_not_a_png.png"
    broken.write_bytes(b"this is deliberately not a PNG file\n")

    job: dict[str, Any] = {
        "job": "chroma-proof-demo",
        "quality": 80,
        "diff_range": "auto",
        "output": "../proof_out/demo",
        "notes": (
            "合成校样: 121x99 奇数主图含等亮异色细竖/横线、红字 SALE、蓝线与无色灰字; "
            "vshift_* 与 hshift_* 是只差 1 像素起点的等大裁框组。"
            "上排/各组对比 4:4:4、4:2:2、4:2:0; whole=整张编码后读局部, "
            "crop=同区域先裁出再单独编码。另含 64x48 偶数图与两个坏输入。"
        ),
        "chroma_legend": legend,
        "images": [
            {
                "name": "odd_chart_121x99",
                "path": odd_png.name,
                "description": "奇数尺寸合成图: 最后一列/行有边框与贴边彩色特征",
                "boxes": odd_boxes,
                "lines": odd_lines,
            },
            {
                "name": "even_chart_64x48",
                "path": even_png.name,
                "description": "偶数尺寸对照图",
                "boxes": even_boxes,
                "lines": even_lines,
            },
            {
                "name": "broken_corrupt_png",
                "path": broken.name,
                "description": "损坏的 PNG(文本字节), 应在清单中标为失败",
                "boxes": [],
            },
            {
                "name": "missing_image",
                "path": "this_file_does_not_exist.png",
                "description": "缺失文件, 应在清单中标为失败",
                "boxes": [],
            },
        ],
    }
    job_path = out / "job.demo.json"
    job_path.write_text(json.dumps(job, ensure_ascii=False, indent=2), encoding="utf-8")
    return job


def main(argv: list[str] | None = None) -> int:
    import argparse

    parser = argparse.ArgumentParser(
        prog="python -m chroma_proof synth",
        description="生成合成校样样图与 job.demo.json",
    )
    parser.add_argument("--dir", default="samples", help="输出目录(默认 samples)")
    args = parser.parse_args(argv)
    job = build_demo_job(args.dir)
    d = Path(args.dir).resolve()
    print(f"[synth] 已生成合成样图与作业清单到 {d}")
    for img in job["images"]:
        p = d / img["path"]
        mark = "OK " if p.exists() else "MISS"
        print(f"  [{mark}] {img['name']}: {img['path']}")
    print(f"[synth] 运行校样: .venv/bin/python -m chroma_proof run {d / 'job.demo.json'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
