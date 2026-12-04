"""filmcorrect 测试：用小型合成数据验证全部硬性需求。

运行：``.venv/bin/python -m pytest tests/ -q``
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest

from filmcorrect.cli import main
from filmcorrect.errors import SizeMismatchError
from filmcorrect.flags import (
    FLAG_DARK_SAT,
    FLAG_EDGE_MISSING,
    FLAG_LIGHT_SAT,
    FLAG_SOURCE_CLIP,
)
from filmcorrect.pngcodec import (
    png_info,
    read_gray_png,
    write_gray_png,
    write_rgb_png,
)

REPO_ROOT = Path(__file__).resolve().parents[1]


# ---------------------------------------------------------------------------
# 合成数据辅助
# ---------------------------------------------------------------------------

W, H = 48, 40
DUST_X, DUST_Y = 30, 10
SAT_RECT = (8, 13, 30, 35)      # x0,x1,y0,y1 半开
PATCH = (6, 17, 6, 17)          # 两张底片共用的已知密度块
DEAD1 = [(20, 20, 255), (24, 24, 0)]


def _scene_fields(bit: int, *, defects: bool = True):
    """生成与 make_demo 同物理模型的小图场（归一化 float）。"""
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float64)
    nx, ny = xx / (W - 1), yy / (H - 1)
    d0 = (0.010 + 0.004 * ny
          + 0.001 * np.sin(xx / 7.0))
    grad = 1.05 - 0.18 * nx - 0.08 * ny
    corner = np.exp(-(((xx - (W - 1)) ** 2 + (yy - (H - 1)) ** 2)
                      / (2 * 10.0 ** 2)))
    vig = 1.0 - (0.80 * corner if defects else 0.0)
    g = 0.80 * grad * vig
    if defects:
        g[:, W - 3:] = 0.004  # 缺边黑条
    return d0, g


def _quantize(v: np.ndarray, bit: int) -> np.ndarray:
    maxv = (1 << bit) - 1
    dtype = np.uint8 if bit == 8 else np.uint16
    return np.clip(np.rint(v * maxv), 0, maxv).astype(dtype)


def _transmission(kind: int = 1) -> np.ndarray:
    t = np.full((H, W), 0.72)
    x0, x1, y0, y1 = PATCH
    t[y0:y1, x0:x1] = 0.90  # 共用密度块
    if kind == 1:
        t[6:30, 33] = 0.22   # 1px 细线
    else:
        t[10:34, 36] = 0.22
    return t


def build_dataset(root: Path, bit: int = 8, *, defects: bool = True,
                  n_dark: int = 2, n_light: int = 4,
                  manifest_kind: str = "csv") -> Path:
    """在 root 下构造一个完整校准组数据集，返回清单路径。"""
    root.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(11)
    d0, g = _scene_fields(bit, defects=defects)
    maxv = (1 << bit) - 1

    for k in range(n_dark):
        d = d0 + rng.normal(0, 0.0012, size=(H, W))
        write_gray_png(root / f"dark_{k+1}.png", _quantize(d, bit))

    for k in range(n_light):
        l = d0 + g + rng.normal(0, 0.002, size=(H, W))
        if defects and k == 1:  # 一张偶然尘点
            yy, xx = np.mgrid[0:H, 0:W]
            l -= 0.35 * np.exp(-((xx - DUST_X) ** 2 + (yy - DUST_Y) ** 2)
                               / (2 * 1.2 ** 2))
        if defects and k == 2:  # 一张饱和块
            x0, x1, y0, y1 = SAT_RECT
            l[y0:y1, x0:x1] = 1.0
        write_gray_png(root / f"light_{k+1}.png", _quantize(l, bit))

    for kind, name, dead in ((1, "neg_1", DEAD1), (2, "neg_2", [])):
        t = _transmission(kind)
        i = d0 + t * g + rng.normal(0, 0.0025, size=(H, W))
        img = _quantize(i, bit)
        for x, y, dn in dead:
            img[y, x] = min(max(dn * maxv / 255, 0), maxv) if bit == 16 else dn
        write_gray_png(root / f"{name}.png", img)

    if manifest_kind == "csv":
        lines = ["path,role,group"]
        for k in range(1, n_dark + 1):
            lines.append(f"dark_{k}.png,dark,g1")
        for k in range(1, n_light + 1):
            lines.append(f"light_{k}.png,light,g1")
        lines += ["neg_1.png,negative,g1", "neg_2.png,negative,g1"]
        mp = root / "manifest.csv"
        mp.write_text("\n".join(lines) + "\n", encoding="utf-8")
        return mp

    data = {
        "groups": {"g1": {
            "dark": [f"dark_{k}.png" for k in range(1, n_dark + 1)],
            "light": [f"light_{k}.png" for k in range(1, n_light + 1)],
        }},
        "negatives": [{"path": "neg_1.png", "group": "g1"},
                      {"path": "neg_2.png", "group": "g1"}],
    }
    mp = root / "manifest.json"
    mp.write_text(json.dumps(data), encoding="utf-8")
    return mp


def run_cli(manifest: Path, out: Path, *extra: str) -> int:
    argv = ["--manifest", str(manifest), "-o", str(out), *extra]
    return main(argv)


def load_report(out: Path) -> dict:
    return json.loads((out / "correction_manifest.json").read_text(encoding="utf-8"))


# ---------------------------------------------------------------------------
# PNG 编解码
# ---------------------------------------------------------------------------

def test_png_codec_roundtrip_8_and_16(tmp_path):
    for bit, dtype in ((8, np.uint8), (16, np.uint16)):
        maxv = (1 << bit) - 1
        a = np.linspace(0, maxv, 256 * 4, dtype=np.float64).reshape(4, 256)
        a = a.astype(dtype)
        p = tmp_path / f"t{bit}.png"
        write_gray_png(p, a)
        info = png_info(p)
        assert (info["bit_depth"], info["color_type"]) == (bit, 0)
        b, rb = read_gray_png(p)
        assert rb == bit and b.dtype == dtype and b.shape == a.shape
        assert np.array_equal(b, a)


def test_png_codec_reads_pillow_16bit(tmp_path):
    PIL = pytest.importorskip("PIL")
    from PIL import Image
    a = ((np.arange(H * W, dtype=np.uint32).reshape(H, W) * 257) % 65536).astype(np.uint16)
    p = tmp_path / "pillow16.png"
    Image.fromarray(a).save(p)  # uint16 数组在 Pillow 中自动为 I;16
    b, bit = read_gray_png(p)
    assert bit == 16 and b.shape == (H, W)
    assert np.array_equal(b, a)


def test_color_png_rejected(tmp_path):
    p = tmp_path / "rgb.png"
    write_rgb_png(p, np.zeros((4, 4, 3), np.uint8))
    with pytest.raises(ValueError):
        read_gray_png(p)


# ---------------------------------------------------------------------------
# 端到端：清单、产物、位深、统计、清单记录
# ---------------------------------------------------------------------------

def test_csv_manifest_end_to_end_outputs_and_records(tmp_path):
    inp = tmp_path / "in"
    manifest = build_dataset(inp, bit=8)
    out = tmp_path / "out"
    rc = run_cli(manifest, out, "--invert", "--preview")
    assert rc == 0

    for name in ("neg_1_corrected.png", "neg_1_problems.png", "neg_1_mask.png",
                "neg_1_preview.png", "neg_2_corrected.png",
                "neg_2_problems.png", "neg_2_mask.png",
                "correction_manifest.json", "per_image_stats.csv"):
        assert (out / name).is_file(), name

    info = png_info(out / "neg_1_corrected.png")
    assert info["bit_depth"] == 8 and info["width"] == W and info["height"] == H

    mask, bit = read_gray_png(out / "neg_1_mask.png")
    assert bit == 8 and mask.shape == (H, W)
    prob = np.array(__import__("PIL.Image", fromlist=["Image"]).open(
        out / "neg_1_problems.png")) if _pil() else None
    if prob is not None:
        assert prob.shape == (H, W, 3)

    report = load_report(out)
    assert report["tool"] == "filmcorrect"
    assert len(report["negatives"]) == 2
    g = report["groups"]["g1"]
    assert len(g["dark_frames"]) == 2 and len(g["light_frames"]) == 4
    for frame in g["dark_frames"] + g["light_frames"]:
        assert len(frame["sha256"]) == 64
        assert Path(frame["resolved_path"]).is_file()
    assert "g1" in report["black_white_points"]
    csv_text = (out / "per_image_stats.csv").read_text(encoding="utf-8-sig")
    assert csv_text.count("\n") >= 3 and "neg_1.png" in csv_text


def test_16bit_output_keeps_depth_and_recovers_levels(tmp_path):
    inp = tmp_path / "in16"
    manifest = build_dataset(inp, bit=16, defects=False, n_light=3)
    out = tmp_path / "out16"
    rc = run_cli(manifest, out, "--keep-negative-orientation")
    assert rc == 0
    assert png_info(out / "neg_1_corrected.png")["bit_depth"] == 16
    corr, bit = read_gray_png(out / "neg_1_corrected.png")
    assert bit == 16 and corr.dtype == np.uint16
    R = load_report(out)["groups"]["g1"]["calibration"]["reference_flat_R"]
    x0, x1, y0, y1 = PATCH
    mean_dn = corr[y0:y1, x0:x1].mean()
    expected = 0.90 * R * 65535
    assert abs(mean_dn - expected) < 400  # 16 位尺度下的噪声/量化容差


def test_json_manifest_group_assignment(tmp_path):
    inp = tmp_path / "injson"
    manifest = build_dataset(inp, manifest_kind="json")
    out = tmp_path / "outjson"
    rc = run_cli(manifest, out)
    assert rc == 0
    report = load_report(out)
    assert set(report["groups"]) == {"g1"}
    assert all(rec["group"] == "g1" for rec in report["negatives"])


# ---------------------------------------------------------------------------
# 硬性需求：尺寸拒绝、防覆盖
# ---------------------------------------------------------------------------

def test_size_mismatch_is_rejected(tmp_path):
    inp = tmp_path / "in"
    manifest = build_dataset(inp)
    # 追加一张尺寸不同的亮场，并改写清单把它加入 g1
    bad = tmp_path / "bad_light.png"
    write_gray_png(bad, np.zeros((H + 5, W + 3), np.uint8))
    # 放到输入目录内并更新清单
    bad_in = inp / "light_bad.png"
    write_gray_png(bad_in, np.zeros((H + 5, W + 3), np.uint8))
    with manifest.open("a", encoding="utf-8") as fh:
        fh.write("light_bad.png,light,g1\n")
    out = tmp_path / "outbad"
    rc = main(["--manifest", str(manifest), "-o", str(out)])
    assert rc == 2
    assert not (out / "neg_1_corrected.png").exists()


def test_direct_cli_size_mismatch_raises(tmp_path):
    a = tmp_path / "a.png"
    b = tmp_path / "b.png"
    write_gray_png(a, np.zeros((H, W), np.uint8))
    write_gray_png(b, np.zeros((H + 1, W), np.uint8))
    with pytest.raises(SizeMismatchError):
        from filmcorrect.calibration import check_group_shapes
        check_group_shapes("g", [a], [a], [b])


def test_output_overlap_guard_blocks_overwrite(tmp_path):
    inp = tmp_path / "same"
    inp.mkdir()
    neg = inp / "neg.png"
    dark = inp / "dark.png"
    light_named_like_output = inp / "neg_corrected.png"  # 与计划输出同名
    write_gray_png(neg, np.full((H, W), 128, np.uint8))
    write_gray_png(dark, np.full((H, W), 10, np.uint8))
    write_gray_png(light_named_like_output, np.full((H, W), 200, np.uint8))
    before = light_named_like_output.read_bytes()

    rc = main(["--negative", str(neg), "--dark", str(dark),
               "--light", str(light_named_like_output),
               "-o", str(inp)])
    assert rc == 2  # OverlapError → CLI 退出码 2
    assert light_named_like_output.read_bytes() == before  # 原件未被覆盖


def test_same_output_dir_suffix_products_never_touch_originals(tmp_path):
    inp = tmp_path / "same_ok"
    manifest = build_dataset(inp)
    before = {p.name: p.read_bytes() for p in inp.glob("*.png")}
    rc = run_cli(manifest, inp)  # 输出目录 == 清单/输入目录
    assert rc == 0
    for name, data in before.items():
        assert (inp / name).read_bytes() == data, f"原件被修改: {name}"
    assert (inp / "neg_1_corrected.png").is_file()


# ---------------------------------------------------------------------------
# 校正质量与问题掩码
# ---------------------------------------------------------------------------

def test_dust_in_one_light_frame_leaves_no_mark(tmp_path):
    inp = tmp_path / "dust"
    manifest = build_dataset(inp, defects=True, n_light=4)
    out = tmp_path / "dustout"
    assert run_cli(manifest, out, "--keep-negative-orientation") == 0
    mask, _ = read_gray_png(out / "neg_1_mask.png")
    corr, _ = read_gray_png(out / "neg_1_corrected.png")
    # 尘点坐标本身不应被标记（被稳健合成成功剔除）
    assert int(mask[DUST_Y, DUST_X]) == 0
    win = corr[DUST_Y - 6:DUST_Y + 7, DUST_X - 6:DUST_X + 7]
    assert abs(int(corr[DUST_Y, DUST_X]) - float(np.median(win))) <= 3
    # 平坦块 CV 很小且均值符合 T*R
    report = load_report(out)
    R = report["groups"]["g1"]["calibration"]["reference_flat_R"]
    x0, x1, y0, y1 = PATCH
    patch = corr[y0:y1, x0:x1].astype(np.float64)
    assert patch.std() / patch.mean() < 0.02
    assert abs(patch.mean() - 0.90 * R * 255) < 6


def test_problem_mask_covers_injected_defects(tmp_path):
    inp = tmp_path / "mask"
    manifest = build_dataset(inp, defects=True)
    out = tmp_path / "maskout"
    assert run_cli(manifest, out) == 0
    mask1, _ = read_gray_png(out / "neg_1_mask.png")
    mask2, _ = read_gray_png(out / "neg_2_mask.png")

    assert mask1[H - 1, W - 1] & FLAG_EDGE_MISSING      # 过暗角/缺边
    assert mask1[20, W - 1] & FLAG_EDGE_MISSING          # 缺边条
    sx0, sx1, sy0, sy1 = SAT_RECT
    assert mask1[(sy0 + sy1) // 2, (sx0 + sx1) // 2] & FLAG_LIGHT_SAT
    assert mask1[DEAD1[0][1], DEAD1[0][0]] & FLAG_SOURCE_CLIP
    assert mask1[DEAD1[1][1], DEAD1[1][0]] & FLAG_SOURCE_CLIP
    # neg_2 没有注入坏点（但有共同校准问题），不应有 SOURCE_CLIP
    assert not (mask2 & FLAG_SOURCE_CLIP).any()


def test_dark_saturation_flagged(tmp_path):
    inp = tmp_path / "darksat"
    manifest = build_dataset(inp, defects=True, n_dark=2)
    # 把第一张暗场的一小块改成满量程（暗场饱和/漏光）
    dark_path = inp / "dark_1.png"
    d, bit = read_gray_png(dark_path)
    d[5:9, 30:34] = 255 if bit == 8 else 65535
    write_gray_png(dark_path, d)
    out = tmp_path / "darksatout"
    assert run_cli(manifest, out) == 0
    mask, _ = read_gray_png(out / "neg_1_mask.png")
    assert mask[7, 32] & FLAG_DARK_SAT
    report = load_report(out)
    assert report["groups"]["g1"]["calibration"]["mask_counts"]["dark_saturated"] > 0


def test_inpaint_policy_replaces_dead_pixels(tmp_path):
    inp = tmp_path / "inp"
    manifest = build_dataset(inp, defects=True)
    out_keep = tmp_path / "keep"
    out_fill = tmp_path / "fill"
    assert run_cli(manifest, out_keep, "--invert") == 0
    assert run_cli(manifest, out_fill, "--invert",
                   "--problem-policy", "inpaint") == 0
    keep, _ = read_gray_png(out_keep / "neg_1_corrected.png")  # 默认反相正片
    fill, _ = read_gray_png(out_fill / "neg_1_corrected.png")
    x, y, _dn = DEAD1[0]
    # keep：死高点经反相被压成输出黑；inpaint：由邻域补齐到中间灰度
    assert int(keep[y, x]) == 0
    local_med = float(np.median(fill[y - 5:y + 6, x - 5:x + 6]))
    assert 40 < int(fill[y, x]) < 220
    assert abs(int(fill[y, x]) - local_med) <= 10


def test_group_wide_points_are_shared_and_density_consistent(tmp_path):
    inp = tmp_path / "pts"
    manifest = build_dataset(inp)
    out = tmp_path / "ptsout"
    assert run_cli(manifest, out, "--invert",
                   "--black-pct", "0.5", "--white-pct", "99.5") == 0
    report = load_report(out)
    pts = report["black_white_points"]["g1"]
    recs = report["negatives"]
    assert recs[0]["points"]["black_point_norm"] == pts["black_point_norm"]
    assert recs[1]["points"]["white_point_norm"] == pts["white_point_norm"]

    p1, _ = read_gray_png(out / "neg_1_corrected.png")
    p2, _ = read_gray_png(out / "neg_2_corrected.png")
    x0, x1, y0, y1 = PATCH
    # 同一密度块在两张底片上经同一组黑白点映射后输出一致
    assert abs(float(p1[y0:y1, x0:x1].mean())
               - float(p2[y0:y1, x0:x1].mean())) <= 5


def test_fixed_group_points_are_used(tmp_path):
    inp = tmp_path / "fixed"
    manifest = build_dataset(inp, defects=False)
    out = tmp_path / "fixedout"
    rc = run_cli(manifest, out, "--invert",
                 "--neg-black-dn", "200", "--neg-white-dn", "40")
    assert rc == 0
    report = load_report(out)
    pts = report["black_white_points"]["g1"]
    assert pts["source"] == "fixed"
    assert abs(pts["black_point_in_corrected_negative_dn"] - 200) < 0.01
    assert abs(pts["white_point_in_corrected_negative_dn"] - 40) < 0.01


def test_direct_cli_mode_with_globs(tmp_path):
    inp = tmp_path / "direct"
    inp.mkdir()
    d0, g = _scene_fields(8, defects=False)
    rng = np.random.default_rng(3)
    for k in range(2):
        write_gray_png(inp / f"dark_{k}.png",
                       _quantize(d0 + rng.normal(0, 0.001, (H, W)), 8))
    for k in range(3):
        write_gray_png(inp / f"light_{k}.png",
                       _quantize(d0 + g + rng.normal(0, 0.002, (H, W)), 8))
    write_gray_png(inp / "neg.png",
                   _quantize(d0 + _transmission() * g, 8))
    out = tmp_path / "directout"
    rc = main(["--negative", str(inp / "neg.png"),
               "--dark", str(inp / "dark_*.png"),
               "--light", str(inp / "light_*.png"),
               "-o", str(out)])
    assert rc == 0
    assert (out / "neg_corrected.png").is_file()
    assert (out / "correction_manifest.json").is_file()


def test_module_entrypoint_subprocess(tmp_path):
    """``python -m filmcorrect`` 真实子进程可跑（用生成的小清单）。"""
    inp = tmp_path / "sub"
    manifest = build_dataset(inp, n_light=2)
    out = tmp_path / "subout"
    import os
    env = {**os.environ, "PYTHONPATH": str(REPO_ROOT)}
    r = subprocess.run(
        [sys.executable, "-m", "filmcorrect", "--manifest", str(manifest),
         "-o", str(out)],
        cwd=str(REPO_ROOT), capture_output=True, text=True, env=env,
    )
    assert r.returncode == 0, r.stderr
    assert (out / "neg_1_corrected.png").is_file()


def _pil():
    try:
        import PIL  # noqa: F401
        return True
    except ImportError:
        return False
