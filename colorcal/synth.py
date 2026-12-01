"""合成验证照片生成器（无外部素材，全部用 numpy + Pillow 绘制）。

生成一个"博物馆拍瓷器 + 角落标定色卡"的场景，并模拟：
- 相机仿射色彩响应（3×3 串扰 + 偏移）+ 传感器噪声；
- 参考照中两块色卡过曝裁切、一块色卡局部镜面反光；
- 批次照片的曝光变化（整体增益）；
- 另一张照片上不同色块的局部高光；
- 一张带 Alpha 通道的透明底 PNG（验证透明度原样保留）。

色块采用 24 色 ColorChecker 风格参考 sRGB 值；P05/P10/P17 设为
holdout（永不参与拟合），P07/P08 等作为反光目标，P16/P19 作为过曝目标。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

from .chart import Chart, Patch, write_chart_csv, write_chart_json
from .imaging import save_png

# ---------------------------------------------------------------- 色卡定义
# (id, 英文名, 中文名, 参考 sRGB hex, 角色)
CANONICAL_PATCHES: list[tuple[str, str, str, str, str]] = [
    ("P01", "Dark Skin", "深肤色", "#735244", "fit"),
    ("P02", "Light Skin", "浅肤色", "#C29682", "fit"),
    ("P03", "Blue Sky", "蓝天", "#577294", "fit"),
    ("P04", "Foliage", "树叶绿", "#425C2A", "fit"),
    ("P05", "Blue Flower", "蓝花(保留)", "#584E9A", "holdout"),
    ("P06", "Bluish Green", "蓝绿", "#43948D", "fit"),
    ("P07", "Orange", "橙色(反光目标)", "#C87424", "fit"),
    ("P08", "Purplish Blue", "紫蓝(反光目标)", "#505BA6", "fit"),
    ("P09", "Moderate Red", "中红", "#B03E43", "fit"),
    ("P10", "Purple", "紫色(保留)", "#5C3C69", "holdout"),
    ("P11", "Yellow Green", "黄绿", "#9FC14B", "fit"),
    ("P12", "Orange Yellow", "橙黄", "#E0A338", "fit"),
    ("P13", "Blue", "钴蓝", "#383D96", "fit"),
    ("P14", "Green", "绿色", "#448949", "fit"),
    ("P15", "Red", "红色", "#A63D3C", "fit"),
    ("P16", "Yellow", "黄色(过曝目标)", "#E2B43E", "fit"),
    ("P17", "Magenta", "品红(保留)", "#A84586", "holdout"),
    ("P18", "Cyan", "青色", "#5392A3", "fit"),
    ("P19", "White", "白(过曝目标)", "#E4E4E0", "fit"),
    ("P20", "Neutral 8", "中性灰8", "#C8C8C4", "fit"),
    ("P21", "Neutral 7", "中性灰7", "#A2A29E", "fit"),
    ("P22", "Neutral 6", "中性灰6", "#7A7A78", "fit"),
    ("P23", "Neutral 5", "中性灰5", "#555554", "fit"),
    ("P24", "Black", "黑", "#343434", "fit"),
]

COLS, ROWS = 6, 4
PATCH_PX, GAP_PX, MARGIN_PX = 72, 14, 26

# 模拟相机的编码域仿射响应 observed = rgb @ A.T + b
CAM_A = np.array([
    [1.030, 0.025, 0.010],
    [0.020, 0.985, 0.020],
    [0.010, 0.030, 1.060],
], dtype=np.float64)
CAM_B = np.array([2.0, 2.0, 3.0], dtype=np.float64)

BLOWOUT_IDS = ("P16", "P19")
SPECULAR_REF_ID = "P07"
SPECULAR_HIGHLIGHT_ID = "P08"
HOLDOUT_IDS = ("P05", "P10", "P17")


@dataclass
class CardGeometry:
    x0: int
    y0: int
    scale: float
    board_rect: tuple[int, int, int, int]
    patch_rects: dict[str, tuple[int, int, int, int]]

    def chart(self, chart_id: str) -> Chart:
        patches = []
        for pid, en, zh, hexcolor, role in CANONICAL_PATCHES:
            r, g, b = (int(hexcolor[i:i + 2], 16) for i in (1, 3, 5))
            patches.append(Patch(id=pid, name=f"{zh}/{en}",
                                 reference=(r, g, b),
                                 rect=self.patch_rects[pid], role=role))
        return Chart(chart_id=chart_id, patches=tuple(patches),
                    coordinate_origin="top-left")


def card_geometry(x0: int, y0: int, scale: float = 1.0) -> CardGeometry:
    """按放置位置与缩放计算卡板和每个色块的整数像素矩形（绘图与表格共用）。"""
    m = int(round(MARGIN_PX * scale))
    gap = int(round(GAP_PX * scale))
    p = int(round(PATCH_PX * scale))
    board_w = 2 * m + COLS * p + (COLS - 1) * gap
    board_h = 2 * m + ROWS * p + (ROWS - 1) * gap
    rects: dict[str, tuple[int, int, int, int]] = {}
    for idx, (pid, *_rest) in enumerate(CANONICAL_PATCHES):
        row, col = divmod(idx, COLS)
        x = x0 + m + col * (p + gap)
        y = y0 + m + row * (p + gap)
        rects[pid] = (x, y, p, p)
    return CardGeometry(x0=x0, y0=y0, scale=scale,
                        board_rect=(x0, y0, board_w, board_h),
                        patch_rects=rects)


# ---------------------------------------------------------------- 绘图辅助
def _vertical_gradient(w: int, h: int, top: tuple[int, int, int],
                       bottom: tuple[int, int, int],
                       y_split: int | None = None,
                       split_top: tuple[int, int, int] | None = None,
                       split_bottom: tuple[int, int, int] | None = None
                       ) -> np.ndarray:
    """竖向线性渐变；给 y_split 时画两段（墙 + 地面/桌体）。"""
    arr = np.zeros((h, w, 3), dtype=np.uint8)

    def _fill(y0: int, y1: int, c_top: tuple[int, int, int],
              c_bottom: tuple[int, int, int]) -> None:
        seg_h = max(1, y1 - y0)
        t = np.linspace(0.0, 1.0, seg_h)[:, None]
        for c in range(3):
            vals = c_top[c] + (c_bottom[c] - c_top[c]) * t
            arr[y0:y1, :, c] = np.clip(np.round(vals), 0, 255).astype(np.uint8)

    if y_split is None:
        _fill(0, h, top, bottom)
    else:
        y_split = max(1, min(h - 1, y_split))
        _fill(0, y_split, top, split_top if split_top else bottom)
        _fill(y_split, h, split_bottom if split_bottom else bottom, bottom)
    return arr


def _composite_overlay(base: Image.Image, draw_fn, blur: float = 0.0) -> Image.Image:
    """在透明图层上执行 draw_fn(layer_draw)，可选高斯模糊后合成回 base。"""
    layer = Image.new("RGBA", base.size, (0, 0, 0, 0))
    draw_fn(ImageDraw.Draw(layer))
    if blur > 0:
        layer = layer.filter(ImageFilter.GaussianBlur(blur))
    return Image.alpha_composite(base.convert("RGBA"), layer)


def _ellipse_overlay(img: Image.Image, box: tuple[int, int, int, int],
                     color: tuple[int, int, int], alpha: int,
                     blur: float = 0.0) -> Image.Image:
    def _draw(d: ImageDraw.ImageDraw) -> None:
        d.ellipse(box, fill=(*color, alpha))
    return _composite_overlay(img, _draw, blur=blur)


def _rect_overlay(img: Image.Image, box: tuple[int, int, int, int],
                  color: tuple[int, int, int], alpha: int,
                  radius: int = 0, blur: float = 0.0) -> Image.Image:
    def _draw(d: ImageDraw.ImageDraw) -> None:
        if radius:
            d.rounded_rectangle(box, radius=radius, fill=(*color, alpha))
        else:
            d.rectangle(box, fill=(*color, alpha))
    return _composite_overlay(img, _draw, blur=blur)


# ---------------------------------------------------------------- 场景元素
def draw_painting(img: Image.Image) -> Image.Image:
    """墙上的一幅装框抽象画（提供博物馆环境与额外色彩）。"""
    d = ImageDraw.Draw(img)
    # 画框
    d.rectangle([108, 108, 472, 424], fill=(86, 58, 34))
    d.rectangle([118, 118, 462, 414], fill=(120, 84, 52))
    # 画布
    d.rectangle([132, 132, 448, 398], fill=(233, 227, 214))
    # 抽象青花图案
    d.ellipse([210, 190, 370, 360], outline=(38, 72, 140), width=10)
    d.ellipse([250, 230, 330, 310], fill=(38, 72, 140))
    for cx, cy in ((190, 200), (390, 220), (200, 350), (380, 350)):
        d.ellipse([cx - 14, cy - 14, cx + 14, cy + 14], fill=(38, 72, 140))
    d.rectangle([392, 330, 424, 362], fill=(178, 44, 40))  # 红色印章
    # 说明牌
    d.rectangle([500, 300, 640, 352], fill=(246, 244, 238), outline=(180, 175, 165))
    for i, wline in enumerate((100, 118, 80)):
        d.rectangle([514, 312 + i * 12, 514 + wline, 318 + i * 12],
                    fill=(120, 120, 120))
    return img


def draw_console_table(img: Image.Image, w: int, table_y: int = 760) -> Image.Image:
    """木质条案：台面 + 前脸 + 木板线。"""
    d = ImageDraw.Draw(img)
    # 台面（顶面高光）
    d.rectangle([0, table_y, w, table_y + 52], fill=(128, 92, 58))
    d.rectangle([0, table_y, w, table_y + 8], fill=(168, 128, 84))
    # 前脸
    d.rectangle([0, table_y + 52, w, table_y + 150], fill=(104, 74, 46))
    for x in range(0, w, 140):
        d.line([(x, table_y + 56), (x, table_y + 148)], fill=(84, 58, 34), width=3)
    d.rectangle([0, table_y + 148, w, table_y + 156], fill=(70, 48, 28))
    return img


def draw_vase(img: Image.Image, vx: int, base_y: int, s: float = 1.0) -> Image.Image:
    """青花瓷器瓶：白釉 + 钴蓝纹饰 + 柔和高光（场景里的局部高光）。

    所有纹饰/明暗/高光都先画在独立图层上，再用瓶身剪影蒙版裁剪，
    保证弦纹、光斑不会溢出到瓶体之外。
    """
    width, height = img.size
    blue = (32, 64, 142)

    body_box = [vx - int(140 * s), base_y - int(310 * s),
                vx + int(140 * s), base_y + int(12 * s)]
    neck_box = [vx - int(38 * s), base_y - int(382 * s),
                vx + int(38 * s), base_y - int(292 * s)]
    rim_box = [vx - int(48 * s), base_y - int(394 * s),
               vx + int(48 * s), base_y - int(362 * s)]
    mouth_box = [vx - int(30 * s), base_y - int(390 * s),
                 vx + int(30 * s), base_y - int(372 * s)]

    # 投影（落在台面/背景上，不裁剪）
    img = _ellipse_overlay(
        img, [vx - int(150 * s), base_y - 6, vx + int(150 * s), base_y + 30],
        (40, 30, 20), alpha=90, blur=12)

    # 瓶体基色
    base = img.convert("RGBA")
    d = ImageDraw.Draw(base)
    d.ellipse(body_box, fill=(244, 243, 238, 255))
    d.rectangle(neck_box, fill=(244, 243, 238, 255))
    d.ellipse(rim_box, fill=(236, 234, 228, 255))
    d.ellipse(mouth_box, fill=(96, 98, 108, 255))

    # 瓶身剪影蒙版（纹饰裁剪用）
    mask = Image.new("L", (width, height), 0)
    md = ImageDraw.Draw(mask)
    md.ellipse(body_box, fill=255)
    md.rectangle(neck_box, fill=255)
    md.ellipse(rim_box, fill=255)
    mask_arr = np.asarray(mask, dtype=np.uint8)

    # ---- 锐利纹饰层：青花 ----
    decor = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    dd = ImageDraw.Draw(decor)
    dd.rectangle([vx - int(38 * s), base_y - int(360 * s),
                  vx + int(38 * s), base_y - int(350 * s)], fill=(*blue, 255))
    dd.rectangle([vx - int(38 * s), base_y - int(312 * s),
                  vx + int(38 * s), base_y - int(302 * s)], fill=(*blue, 255))
    width_line = max(3, int(8 * s))
    dd.ellipse([vx - int(140 * s), base_y - int(252 * s),
                vx + int(140 * s), base_y - int(192 * s)],
               outline=(*blue, 255), width=width_line)
    dd.ellipse([vx - int(140 * s), base_y - int(96 * s),
                vx + int(140 * s), base_y - int(40 * s)],
               outline=(*blue, 255), width=width_line)
    motifs = [(-70, -170), (60, -150), (-30, -96), (82, -66), (-92, -60), (10, -210)]
    for dx, dy in motifs:
        cx, cy = vx + int(dx * s), base_y + int(dy * s)
        petal = max(3, int(7 * s))
        for k in range(5):
            ang = 2 * np.pi * k / 5
            px = cx + int(13 * s) * np.cos(ang)
            py = cy + int(13 * s) * np.sin(ang)
            dd.ellipse([px - petal, py - petal, px + petal, py + petal],
                        fill=(*blue, 255))
        dd.ellipse([cx - int(6 * s), cy - int(6 * s),
                    cx + int(6 * s), cy + int(6 * s)], fill=(240, 240, 236, 255))
    rng = np.random.default_rng(11)
    for _ in range(26):
        dx = int(rng.integers(-110, 110))
        dy = int(rng.integers(-280, -30))
        if (dx / (130 * s)) ** 2 + ((dy + 150 * s) / (150 * s)) ** 2 > 1.0:
            continue
        cx, cy = vx + dx, base_y + dy
        rr = max(2, int(3 * s))
        dd.ellipse([cx - rr, cy - rr, cx + rr, cy + rr], fill=(*blue, 255))
    decor = _clip_layer_to_mask(decor, mask_arr)
    base = Image.alpha_composite(base, decor)

    # ---- 柔和层：体积阴影 + 釉面高光（模糊后同样裁剪到瓶身）----
    soft = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    sd = ImageDraw.Draw(soft)
    sd.ellipse([vx - int(138 * s), base_y - int(300 * s),
                vx - int(10 * s), base_y + int(8 * s)],
               fill=(110, 118, 140, 38))
    sd.ellipse([vx - int(108 * s), base_y - int(296 * s),
                vx - int(52 * s), base_y - int(118 * s)],
               fill=(255, 255, 255, 165))
    soft = soft.filter(ImageFilter.GaussianBlur(max(1.0, 7 * s)))
    core = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    cd = ImageDraw.Draw(core)
    cd.ellipse([vx - int(92 * s), base_y - int(270 * s),
                vx - int(66 * s), base_y - int(180 * s)],
               fill=(255, 255, 255, 210))
    core = core.filter(ImageFilter.GaussianBlur(max(0.5, 2 * s)))
    for layer in (soft, core):
        layer = _clip_layer_to_mask(layer, mask_arr)
        base = Image.alpha_composite(base, layer)
    return base


def _clip_layer_to_mask(layer: Image.Image, mask_arr: np.ndarray) -> Image.Image:
    """把 RGBA 图层的 alpha 与剪影蒙版取 min，使内容不溢出瓶体。"""
    alpha = np.asarray(layer.getchannel("A"), dtype=np.uint16)
    clipped = np.minimum(alpha, mask_arr.astype(np.uint16)).astype(np.uint8)
    layer.putalpha(Image.fromarray(clipped, mode="L"))
    return layer


def draw_card(img: Image.Image, geom: CardGeometry) -> Image.Image:
    """绘制标定色卡：白板 + 24 个精确参考色色块（矩形与 geom 一致）。"""
    x0, y0, bw, bh = geom.board_rect
    # 卡板投影
    img = _rect_overlay(img, [x0 + 10, y0 + 12, x0 + bw + 10, y0 + bh + 12],
                        (30, 25, 20), alpha=110, radius=6, blur=14)
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([x0, y0, x0 + bw, y0 + bh], radius=6,
                         fill=(248, 246, 240), outline=(206, 200, 188), width=2)
    for pid, _en, _zh, hexcolor, _role in CANONICAL_PATCHES:
        px, py, pw, ph = geom.patch_rects[pid]
        r, g, b = (int(hexcolor[i:i + 2], 16) for i in (1, 3, 5))
        d.rectangle([px, py, px + pw - 1, py + ph - 1], fill=(r, g, b))
    return img


def render_scene(width: int, height: int, geom: CardGeometry,
                 vase_x: int = 620, vase_scale: float = 1.0,
                 transparent: bool = False) -> np.ndarray:
    """渲染主场景，返回 uint8 数组（不透明为 HxWx3；透明底为 HxWx4）。"""
    if transparent:
        canvas = Image.new("RGBA", (width, height), (0, 0, 0, 0))
        # 透明底只画瓷器与色卡（模拟抠图 PNG），各元素自带投影 alpha
        canvas = draw_vase(canvas, vase_x, height - 60, s=vase_scale)
        canvas = draw_card(canvas, geom)
        return np.asarray(canvas, dtype=np.uint8)

    bg = _vertical_gradient(
        width, height,
        top=(217, 209, 195), bottom=(196, 185, 166),
        y_split=760,
        split_top=(198, 187, 168), split_bottom=(150, 118, 86))
    img = Image.fromarray(bg, mode="RGB")
    img = draw_painting(img)
    img = draw_console_table(img, width, table_y=760)
    img = draw_vase(img, vase_x, base_y=762, s=vase_scale)
    img = draw_card(img, geom)
    return np.asarray(img.convert("RGB"), dtype=np.uint8)


# ---------------------------------------------------------------- 相机模拟
def camera_photo(rgb_u8: np.ndarray, exposure: float = 1.0, seed: int = 0,
                 noise_sigma: float = 2.0,
                 A: np.ndarray | None = None,
                 b: np.ndarray | None = None) -> np.ndarray:
    """对理想 sRGB 场景施加仿射相机响应 + 曝光增益 + 噪声，返回 uint8 RGB。"""
    A = CAM_A if A is None else A
    b = CAM_B if b is None else b
    x = rgb_u8[:, :, :3].astype(np.float64)
    with np.errstate(divide="ignore", over="ignore", invalid="ignore"):
        out = x @ A.T + b
    out *= exposure
    rng = np.random.default_rng(seed)
    out += rng.normal(0.0, noise_sigma, size=out.shape)
    return np.clip(np.round(out), 0, 255).astype(np.uint8)


def blow_out_patch(rgb_u8: np.ndarray, rect: tuple[int, int, int, int],
                   seed: int = 0) -> None:
    """把色块内部改成过曝裁切（近全白 + 极小噪声），原地修改。"""
    x, y, w, h = rect
    pad = max(2, int(round(min(w, h) * 0.04)))
    region = rgb_u8[y + pad:y + h - pad, x + pad:x + w - pad]
    rng = np.random.default_rng(seed)
    region[:, :, :] = np.clip(
        255 + rng.normal(0, 1.2, size=region.shape), 0, 255).astype(np.uint8)


def add_specular_blob(rgb_u8: np.ndarray, rect: tuple[int, int, int, int],
                      peak: float = 175.0, center: tuple[float, float] = (0.45, 0.42),
                      radii: tuple[float, float] = (0.42, 0.38),
                      exponent: float = 1.5, seed: int = 0) -> None:
    """在色块上叠加径向白色镜面反光斑（原地修改）。"""
    x, y, w, h = rect
    hh, ww = rgb_u8.shape[:2]
    x0, y0 = max(0, x), max(0, y)
    x1, y1 = min(ww, x + w), min(hh, y + h)
    ys, xs = np.mgrid[y0:y1, x0:x1]
    cx = x + w * center[0]
    cy = y + h * center[1]
    rx = max(1.0, w * radii[0])
    ry = max(1.0, h * radii[1])
    d = np.sqrt(((xs - cx) / rx) ** 2 + ((ys - cy) / ry) ** 2)
    mask = np.clip(1.0 - d, 0.0, 1.0) ** exponent
    add = (peak * mask)[:, :, None]
    region = rgb_u8[y0:y1, x0:x1].astype(np.float64)
    region += add
    rgb_u8[y0:y1, x0:x1] = np.clip(np.round(region), 0, 255).astype(np.uint8)


# ---------------------------------------------------------------- 数据集生成
@dataclass
class DemoDataset:
    root: Path
    images: dict[str, Path] = field(default_factory=dict)
    charts: dict[str, Path] = field(default_factory=dict)
    hashes: dict[str, str] = field(default_factory=dict)


def _sha256(path: Path) -> str:
    import hashlib
    return hashlib.sha256(path.read_bytes()).hexdigest()


def write_demo_dataset(root: str | Path) -> DemoDataset:
    """生成全套合成照片与对应色块表，返回路径与输入文件哈希。"""
    root = Path(root)
    img_dir = root / "images"
    chart_dir = root / "charts"
    img_dir.mkdir(parents=True, exist_ok=True)
    chart_dir.mkdir(parents=True, exist_ok=True)
    ds = DemoDataset(root=root)

    # ---- 参考照：卡片在右下角，scale 0.82 ----
    geom_ref = card_geometry(908, 458, 0.82)
    master_ref = render_scene(1400, 1000, geom_ref, vase_x=620, vase_scale=1.0)
    photo_ref = camera_photo(master_ref, exposure=1.0, seed=101)
    blow_out_patch(photo_ref, geom_ref.patch_rects[BLOWOUT_IDS[0]], seed=11)
    blow_out_patch(photo_ref, geom_ref.patch_rects[BLOWOUT_IDS[1]], seed=12)
    add_specular_blob(photo_ref, geom_ref.patch_rects[SPECULAR_REF_ID],
                      peak=178.0, center=(0.42, 0.40), seed=13)
    p_ref = img_dir / "photo_ref.png"
    Image.fromarray(photo_ref, mode="RGB").save(p_ref, format="PNG")
    ds.images["ref"] = p_ref
    c_ref = geom_ref.chart("museum-card-24-ref")
    ds.charts["ref_csv"] = write_chart_csv(c_ref, chart_dir / "chart_ref.csv")
    ds.charts["ref_json"] = write_chart_json(c_ref, chart_dir / "chart_ref.json")

    # ---- 批次 A：曝光变暗 0.66，卡片移到左侧并缩小 ----
    geom_exp = card_geometry(58, 486, 0.72)
    master_exp = render_scene(1400, 1000, geom_exp, vase_x=640, vase_scale=1.0)
    photo_exp = camera_photo(master_exp, exposure=0.66, seed=202,
                             noise_sigma=2.4)
    p_exp = img_dir / "photo_exposure.png"
    Image.fromarray(photo_exp, mode="RGB").save(p_exp, format="PNG")
    ds.images["exposure"] = p_exp
    c_exp = geom_exp.chart("museum-card-24-exposure")
    ds.charts["exposure"] = write_chart_json(c_exp, chart_dir / "chart_exposure.json")

    # ---- 批次 B：同机位同曝光，但 P08 出现新的局部反光 ----
    master_hl = render_scene(1400, 1000, geom_ref, vase_x=620, vase_scale=1.0)
    photo_hl = camera_photo(master_hl, exposure=1.0, seed=303)
    add_specular_blob(photo_hl, geom_ref.patch_rects[SPECULAR_HIGHLIGHT_ID],
                      peak=196.0, center=(0.56, 0.48), radii=(0.46, 0.40))
    # 卡板边缘一道扫光（位于色块间隙/卡板上，不覆盖采样区）
    bx, by, bw, bh = geom_ref.board_rect
    add_specular_blob(photo_hl, (bx + int(bw * 0.55), by + 6,
                                  int(bw * 0.30), 26),
                      peak=120.0, center=(0.5, 0.5), radii=(0.5, 0.5))
    p_hl = img_dir / "photo_highlight.png"
    Image.fromarray(photo_hl, mode="RGB").save(p_hl, format="PNG")
    ds.images["highlight"] = p_hl
    c_hl = geom_ref.chart("museum-card-24-highlight")
    ds.charts["highlight"] = write_chart_json(c_hl, chart_dir / "chart_highlight.json")

    # ---- 批次 C：RGBA 透明底抠图 PNG（验证 alpha 原样保留）----
    geom_a = card_geometry(16, 268, 0.62)
    master_a = render_scene(720, 540, geom_a, vase_x=520, vase_scale=0.72,
                            transparent=True)
    rgb_a = camera_photo(master_a[:, :, :3], exposure=1.0, seed=404)
    alpha_a = master_a[:, :, 3].copy()
    p_alpha = img_dir / "photo_alpha.png"
    save_png(p_alpha, rgb_a, alpha=alpha_a)
    ds.images["alpha"] = p_alpha
    c_a = geom_a.chart("museum-card-24-alpha")
    ds.charts["alpha"] = write_chart_json(c_a, chart_dir / "chart_alpha.json")

    # ---- 样本不足用的小表：只给 3 个色块坐标 ----
    small = Chart(chart_id="too-few-3", patches=tuple(
        Patch(id=f"S{i+1}", name=f"小表色块{i+1}",
              reference=_hex_rgb(CANONICAL_PATCHES[i][3]),
              rect=geom_ref.patch_rects[CANONICAL_PATCHES[i][0]], role="fit")
        for i in range(3)))
    ds.charts["too_few"] = write_chart_json(small, chart_dir / "chart_too_few.json")

    for key, p in ds.images.items():
        ds.hashes[key] = _sha256(p)
    return ds


def _hex_rgb(hexcolor: str) -> tuple[int, int, int]:
    return tuple(int(hexcolor[i:i + 2], 16) for i in (1, 3, 5))  # type: ignore[return-value]
