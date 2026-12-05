"""IO、合成图样与 CLI 端到端测试。"""

from __future__ import annotations

import csv
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from bayer_repair.io_utils import (
    read_defect_csv,
    read_png16,
    write_png16,
    write_report_csv,
    write_unprocessed_csv,
)
from bayer_repair.preview import build_preview
from bayer_repair.repair import repair_defects
from bayer_repair.samplegen import CROPS, SEED_DEFECTS, generate_sample

# ---------- PNG 往返 ----------


def test_png16_roundtrip(tmp_path):
    rng = np.random.default_rng(0)
    img = rng.integers(0, 65536, size=(13, 17), dtype=np.uint16)
    path = tmp_path / "raw.png"
    write_png16(path, img)
    # Pillow 识别为 16 位模式。
    with Image.open(path) as im:
        assert im.mode in ("I;16", "I;16B", "I;16L")
        assert im.size == (17, 13)
    back = read_png16(path)
    assert back.dtype == np.uint16
    assert np.array_equal(back, img)


def test_read_8bit_png_promotes(tmp_path):
    img = np.full((4, 4), 255, dtype=np.uint8)
    path = tmp_path / "eight.png"
    Image.fromarray(img, mode="L").save(path)
    back = read_png16(path)
    assert back.dtype == np.uint16
    assert int(back[0, 0]) == 65280  # 255 << 8


def test_reject_color_png(tmp_path):
    path = tmp_path / "color.png"
    Image.new("RGB", (4, 4)).save(path)
    with pytest.raises(ValueError):
        read_png16(path)


# ---------- CSV 坐标帧 ----------


def _write_csv(path: Path, header: str, rows):
    path.write_text(
        header + "\n" + "\n".join(",".join(map(str, r)) for r in rows) + "\n",
        encoding="utf-8",
    )


def test_defect_csv_sensor_to_crop_mapping(tmp_path):
    p = tmp_path / "d.csv"
    _write_csv(p, "sensor_row,sensor_col,kind", [(10, 12, "hot"), (5, 7, "cold")])
    pts, _ = read_defect_csv(p, frame="sensor", crop_origin=(4, 6))
    assert sorted(pts) == [(1, 1), (6, 6)]


def test_defect_csv_crop_frame_and_alt_headers(tmp_path):
    p = tmp_path / "d.csv"
    _write_csv(p, "row,col", [(3, 4)])
    pts, _ = read_defect_csv(p, frame="crop")
    assert pts == [(3, 4)]

    p2 = tmp_path / "d2.csv"
    _write_csv(p2, "y,x", [(1, 2)])
    pts2, _ = read_defect_csv(p2, frame="crop")
    assert pts2 == [(1, 2)]


def test_report_and_unprocessed_csv(tmp_path):
    img = np.full((8, 8), 10000, dtype=np.uint16)
    img[0, 0] = 65000
    res = repair_defects(img, [(0, 0), (4, 4)], pattern="RGGB", min_references=4)
    report = tmp_path / "report.csv"
    unproc = tmp_path / "un.csv"
    write_report_csv(report, res.records)
    n = write_unprocessed_csv(unproc, res.records)
    assert n == 1
    with open(unproc, newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    assert len(rows) == 1
    assert rows[0]["status"] == "insufficient_reference"
    # 报告里两种坐标系都在。
    with open(report, newline="", encoding="utf-8") as f:
        all_rows = list(csv.DictReader(f))
    assert {"crop_row", "crop_col", "sensor_row", "sensor_col"} <= set(
        all_rows[0].keys()
    )


# ---------- 合成图样 ----------


def test_generate_sample_layout(tmp_path):
    paths = generate_sample(tmp_path / "sample")
    for name, path in paths.items():
        assert path.exists(), name
    sensor = read_png16(paths["sensor_png"])
    assert sensor.dtype == np.uint16 and sensor.shape == (64, 72)
    # 近饱和区确实存在。
    assert sensor.max() >= 62000
    # 暗区存在。
    assert sensor.min() < 4000


def test_parity_crops_select_same_sensor_color(tmp_path):
    paths = generate_sample(tmp_path / "sample")
    even = read_png16(paths["crop_even_png"])
    odd = read_png16(paths["crop_odd_png"])
    origin_even = CROPS["crop_even"]["origin"]
    origin_odd = CROPS["crop_odd"]["origin"]

    pts_even, _ = read_defect_csv(paths["crop_even_defects_crop"], frame="crop")
    pts_odd, _ = read_defect_csv(paths["crop_odd_defects_crop"], frame="crop")
    res_even = repair_defects(
        even, pts_even, pattern="RGGB", crop_origin=origin_even, min_references=4
    )
    res_odd = repair_defects(
        odd, pts_odd, pattern="RGGB", crop_origin=origin_odd, min_references=4
    )

    # 同一传感器坏点在两种奇偶裁片里报告的颜色必须一致。
    def color_map(res):
        return {(r.sensor_row, r.sensor_col): r.color for r in res.records}

    cm_even, cm_odd = color_map(res_even), color_map(res_odd)
    common = set(cm_even) & set(cm_odd)
    assert common  # 两裁片有重叠坏点
    for key in common:
        assert cm_even[key] == cm_odd[key]

    # R/B 角点同色参考少（无对角邻居），必然因参考不足被保留；
    # G 角点带对角参考、达到加倍门槛时允许 flat_mean 修补（设计行为）。
    even_unproc = {(r.crop_row, r.crop_col): r for r in res_even.unprocessed}
    assert (0, 0) in even_unproc and (39, 47) in even_unproc
    odd_unproc = res_odd.unprocessed
    assert len(odd_unproc) >= 1
    for rec in odd_unproc:
        assert rec.replacement is None


def test_sensor_frame_and_crop_frame_tables_equivalent(tmp_path):
    paths = generate_sample(tmp_path / "sample")
    origin = CROPS["crop_even"]["origin"]
    img = read_png16(paths["crop_even_png"])
    pts_crop, _ = read_defect_csv(paths["crop_even_defects_crop"], frame="crop")
    pts_sensor, _ = read_defect_csv(
        paths["crop_even_defects_sensor"], frame="sensor", crop_origin=origin
    )
    assert sorted(pts_crop) == sorted(pts_sensor)
    r1 = repair_defects(img, pts_crop, pattern="RGGB", crop_origin=origin)
    r2 = repair_defects(img, pts_sensor, pattern="RGGB", crop_origin=origin)
    assert np.array_equal(r1.image, r2.image)


def test_sensor_table_out_of_crop_points_are_recorded(tmp_path):
    # 传感器坐标系表里故意带两个落在裁片之外的点。
    paths = generate_sample(tmp_path / "sample")
    origin = CROPS["crop_even"]["origin"]
    size = CROPS["crop_even"]["size"]
    img = read_png16(paths["crop_even_png"])
    pts, _ = read_defect_csv(
        paths["sensor_defects"], frame="sensor", crop_origin=origin
    )
    res = repair_defects(img, pts, pattern="RGGB", crop_origin=origin)
    out = [r for r in res.records if r.status == "out_of_crop"]
    # 传感器表内明确放置的两个裁片外点必须被记录；其它种子缺陷若几何上
    # 落在裁片外也会一并出现在这里。
    sensor_coords = {(r.sensor_row, r.sensor_col) for r in out}
    assert {(2, 2), (60, 70)} <= sensor_coords
    assert len(out) >= 2
    for rec in out:
        assert not (0 <= rec.crop_row < size[0] and 0 <= rec.crop_col < size[1])
    # 裁片外点不触碰任何像素：所有改动位置都必须来自裁片内的坏点。
    in_crop = {
        (r.crop_row, r.crop_col) for r in res.records if r.status != "out_of_crop"
    }
    changed = set(map(tuple, np.argwhere(res.image != img)))
    assert changed <= in_crop


def test_seed_defects_are_hot_and_repairable_in_flat_zone(tmp_path):
    # 孤立热点（暗区，远离斜边）修补后应显著回落且报告参考充足。
    paths = generate_sample(tmp_path / "sample")
    img = read_png16(paths["crop_even_png"])
    origin = CROPS["crop_even"]["origin"]
    pts, _ = read_defect_csv(
        paths["crop_even_defects_sensor"], frame="sensor", crop_origin=origin
    )
    res = repair_defects(img, pts, pattern="RGGB", crop_origin=origin, min_references=4)
    target_sensor = SEED_DEFECTS[0][:2]  # (12,20) 暗区孤立热点
    rec = next(r for r in res.records if (r.sensor_row, r.sensor_col) == target_sensor)
    assert rec.status == "repaired"
    assert rec.original > 65000
    assert rec.replacement < 8000  # 回落到暗区量级


def test_preview_builds(tmp_path):
    paths = generate_sample(tmp_path / "sample")
    img = read_png16(paths["crop_even_png"])
    origin = CROPS["crop_even"]["origin"]
    pts, _ = read_defect_csv(paths["crop_even_defects_crop"], frame="crop")
    res = repair_defects(img, pts, pattern="RGGB", crop_origin=origin)
    preview = build_preview(img, res.image, res.records, "RGGB", origin)
    out = tmp_path / "preview.png"
    preview.save(out)
    with Image.open(out) as im:
        assert im.mode == "RGB"
        assert im.width > img.shape[1] * 3


# ---------- CLI 端到端 ----------


def _run_cli(args, cwd):
    return subprocess.run(
        [sys.executable, "-m", "bayer_repair", *args],
        cwd=cwd,
        capture_output=True,
        text=True,
        check=False,
    )


def test_cli_generate_and_repair_end_to_end(tmp_path):
    repo_root = Path(__file__).resolve().parents[1]
    gen = _run_cli(["generate", str(tmp_path / "sample")], cwd=repo_root)
    assert gen.returncode == 0, gen.stderr

    out_dir = tmp_path / "run"
    repair = _run_cli(
        [
            "repair",
            str(tmp_path / "sample" / "crop_even" / "crop.png"),
            str(tmp_path / "sample" / "crop_even" / "defects_sensor.csv"),
            "-o",
            str(out_dir / "fixed.png"),
            "--report",
            str(out_dir / "report.csv"),
            "--unprocessed",
            str(out_dir / "unprocessed.csv"),
            "--preview",
            str(out_dir / "preview.png"),
            "--pattern",
            "RGGB",
            "--origin",
            "4,6",
            "--frame",
            "sensor",
        ],
        cwd=repo_root,
    )
    assert repair.returncode == 0, repair.stderr
    assert (out_dir / "fixed.png").exists()
    assert (out_dir / "report.csv").exists()
    assert (out_dir / "unprocessed.csv").exists()
    assert (out_dir / "preview.png").exists()

    fixed = read_png16(out_dir / "fixed.png")
    assert fixed.dtype == np.uint16
    with open(out_dir / "unprocessed.csv", newline="", encoding="utf-8") as f:
        un_rows = list(csv.DictReader(f))
    # 至少有一个贴边点被保留并记录。
    assert len(un_rows) >= 1
    assert all(row["replacement"] == "" for row in un_rows)


def test_cli_dry_run_writes_no_image(tmp_path):
    repo_root = Path(__file__).resolve().parents[1]
    paths = generate_sample(tmp_path / "sample")
    out_dir = tmp_path / "dry"
    proc = _run_cli(
        [
            "inspect",
            str(paths["crop_odd_png"]),
            str(paths["crop_odd_defects_crop"]),
            "--report",
            str(out_dir / "report.csv"),
            "--unprocessed",
            str(out_dir / "un.csv"),
            "--pattern",
            "RGGB",
            "--origin",
            "5,7",
            "--frame",
            "crop",
        ],
        cwd=repo_root,
    )
    assert proc.returncode == 0, proc.stderr
    assert (out_dir / "report.csv").exists()
    assert not (out_dir / "fixed.png").exists()
