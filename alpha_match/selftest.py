#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
alpha_match 端到端自检：在 $TMPDIR 下生成小素材 -> 以子进程运行 CLI ->
校验时间表/报告/PNG 像素/预览图/报错退出码。

运行：
  python3 alpha_match/selftest.py
退出码 0 表示全部通过。
"""

from __future__ import annotations

import json
import os
import struct
import subprocess
import sys
import tempfile
import zlib
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
TOOL = HERE / "alpha_match.py"
sys.path.insert(0, str(HERE))
import make_fixtures  # noqa: E402

PY = sys.executable
ENV = dict(os.environ)
ENV["PYTHONDONTWRITEBYTECODE"] = "1"

PASS = 0
FAIL = 0


def check(cond, msg):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  PASS  {msg}")
    else:
        FAIL += 1
        print(f"  FAIL  {msg}")


def run_cli(work: Path, *args, expect_rc=0):
    cmd = [PY, "-B", str(TOOL), *args]
    p = subprocess.run(cmd, cwd=str(ROOT), env=ENV,
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                       text=True)
    if p.returncode != expect_rc:
        print(f"  --- CLI args: {' '.join(args)}")
        print(f"  --- expected rc={expect_rc} got={p.returncode}")
        print("  --- stdout:\n", p.stdout[-2000:])
        print("  --- stderr:\n", p.stderr[-3000:])
    check(p.returncode == expect_rc,
          f"CLI 退出码 {p.returncode} == {expect_rc} ({args[0]} {args[1] if len(args)>1 else ''})")
    return p


def read_png_rgba(path: Path):
    data = path.read_bytes()
    assert data.startswith(b"\x89PNG\r\n\x1a\n"), "not a PNG"
    pos, idat = 8, b""
    w = h = ct = None
    while pos < len(data):
        ln = struct.unpack(">I", data[pos:pos + 4])[0]
        typ = data[pos + 4:pos + 8]
        chunk = data[pos + 8:pos + 8 + ln]
        if typ == b"IHDR":
            w, h, _bd, ct = struct.unpack(">IIBB", chunk[:10])
        elif typ == b"IDAT":
            idat += chunk
        pos += 12 + ln
    raw = zlib.decompress(idat)
    channels = 4 if ct == 6 else 3
    stride = w * channels
    px = bytearray(w * h * channels)
    for y in range(h):
        assert raw[y * (stride + 1)] == 0, "selftest 只支持 filter 0 的 PNG"
        px[y * stride:(y + 1) * stride] = raw[
            y * (stride + 1) + 1:(y + 1) * (stride + 1)]
    return w, h, ct, bytes(px)


def read_csv(path: Path):
    import csv
    with path.open(encoding="utf-8", newline="") as fh:
        return list(csv.DictReader(fh))


def ffmpeg_raw(path: Path, pix: str) -> bytes:
    p = subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", str(path),
         "-f", "rawvideo", "-pix_fmt", pix, "-"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    assert p.returncode == 0, p.stderr.decode()
    return p.stdout


def main() -> int:
    base = Path(tempfile.mkdtemp(prefix="alpha_selftest_", dir=tempfile.gettempdir()))
    fix = base / "fixtures"
    work = base / "work"
    work.mkdir()
    print(f"[selftest] 工作目录: {base}")
    made = make_fixtures.generate_all(fix)
    check(len(made) == 9, f"生成 9 组素材（实际 {len(made)}）")

    A = fix / "aligned"
    O = fix / "offset_noninteger"
    C = fix / "compete"
    T = fix / "tail_early"
    E = fix / "extra_segment"
    H = fix / "head_early"
    R = fix / "range_limited"
    M = fix / "mp4_pair"
    B = fix / "bad_size"

    # ---------- 1) aligned 导出：像素逐字节正确 ----------
    out = work / "aligned_export"
    run_cli(work, "export", "--color", str(A / "color.mov"), "--mask", str(A / "mask.mov"),
            "-o", str(out))
    pngs = sorted((out / "rgba").glob("color_*.png"))
    check(len(pngs) == 8, f"aligned 写出 8 帧 PNG（实际 {len(pngs)}）")
    color_raw = ffmpeg_raw(A / "color.mov", "rgb24")
    mask_raw = ffmpeg_raw(A / "mask.mov", "gray")
    w, h, ct, px = read_png_rgba(pngs[0])
    check((w, h, ct) == (160, 120, 6), "输出 PNG 为 160x120 RGBA")
    n = w * h
    rgb_exact = all(px[i * 4:i * 4 + 3] == color_raw[i * 3:i * 3 + 3] for i in range(n))
    alpha_exact = all(px[i * 4 + 3] == mask_raw[i] for i in range(n))
    check(rgb_exact, "RGBA 的 RGB 与无损彩色源逐字节一致")
    check(alpha_exact, "RGBA 的 alpha 与全范围灰度源逐字节一致")
    rep = json.loads((out / "report.json").read_text(encoding="utf-8"))
    check(rep["summary"]["matched_color_frames"] == 8
          and rep["summary"]["missing_color_frames"] == 0, "aligned 报告 8/8 命中")
    check((out / "preview_contact.png").is_file(), "aligned 预览图存在")
    pw, ph, pct, _ = read_png_rgba(out / "preview_contact.png")
    check(pct == 2 and pw > 480 and ph > 300, f"预览图为 RGB 接触表 ({pw}x{ph})")

    # ---------- 2) 非整帧偏移 ----------
    out = work / "offset_check"
    p = run_cli(work, "check", "--color", str(O / "color.mp4"),
                "--mask", str(O / "mask.mov"), "-o", str(out),
                "--mask-offset", "0.01")
    rows = read_csv(out / "timeline.csv")
    check(len(rows) == 12, "offset 时间表 12 行")
    same_index = all(r["mask_index"] == r["color_index"] for r in rows)
    check(same_index, "+0.01s 偏移下仍按同序号匹配（10ms < 半帧）")
    deltas = [float(r["delta_color_minus_mask"]) for r in rows]
    check(all(abs(d + 0.01) < 2e-4 for d in deltas),
          f"所有差值 ≈ -10ms（范围 {min(deltas):.6f}..{max(deltas):.6f}）")
    rep = json.loads((out / "report.json").read_text(encoding="utf-8"))
    check(rep["first_mismatch"]["kind"] == "timing_offset", "首处错位类型 timing_offset")
    # 负偏移同样验证符号
    out_neg = work / "offset_check_neg"
    run_cli(work, "check", "--color", str(O / "color.mp4"), "--mask", str(O / "mask.mov"),
            "-o", str(out_neg), "--mask-offset", "-0.01", "--no-preview")
    rows_neg = read_csv(out_neg / "timeline.csv")
    d0 = float(rows_neg[0]["delta_color_minus_mask"])
    check(abs(d0 - 0.01) < 2e-4, f"负偏移 -0.01 -> delta≈+10ms（实际 {d0:.6f}）")

    # ---------- 3) 连续两帧竞争同一遮罩：fail 拦截 + empty 透明帧 ----------
    common_compete = ["--color", str(C / "color.mp4"), "--mask", str(C / "mask.mov"),
                      "--mask-offset", "0.0166666667", "--tolerance", "0.02"]
    out_fail = work / "compete_fail"
    run_cli(work, "export", *common_compete, "-o", str(out_fail), expect_rc=2)
    check(not (out_fail / "rgba").exists(), "fail 策略：缺失时不创建 rgba 帧目录")
    check((out_fail / "timeline.csv").is_file() and (out_fail / "report.json").is_file(),
          "fail 策略：检查产物（时间表/报告/预览）仍写出")
    rows = read_csv(out_fail / "timeline.csv")
    by_i = {int(r["color_index"]): r for r in rows}
    check(by_i[0]["status"] == "matched" and by_i[0]["mask_index"] == "0",
          "竞争对第 1 帧 C0 取得 M0")
    check(by_i[1]["status"] == "missing"
          and by_i[1]["reason"] == "mask_frames_already_used"
          and by_i[1]["preferred_mask_index"] == "0"
          and by_i[1]["contested"] == "true",
          "竞争对第 2 帧 C1 因 M0 已被占用而缺失并记录 contested/preferred=M0")
    rep = json.loads((out_fail / "report.json").read_text(encoding="utf-8"))
    ce = rep["anomalies"]["contention_events"]
    check(len(ce) == 3 and {e["color_index"] for e in ce} == {1, 3, 5},
          f"报告记录 3 次竞争失败（C1/C3/C5，实际 {[e['color_index'] for e in ce]}）")
    check(rep["export"]["status"] == "halted_at_check:missing_mask", "报告导出状态=halted")
    # 预览图里应能找到红色轮廓像素与棋盘灰
    _w, _h, _ct, prev = read_png_rgba(out_fail / "preview_contact.png")
    has_red = any(prev[i] > 200 and prev[i + 1] < 80 and prev[i + 2] < 110
                  for i in range(0, len(prev), 3))
    has_checker_gray = any(abs(prev[i] - 204) < 3 and abs(prev[i + 1] - 204) < 3
                           for i in range(0, len(prev), 3))
    check(has_red, "竞争预览含红色合成边界像素")
    check(has_checker_gray, "竞争预览含棋盘格灰色 (204)")

    out_empty = work / "compete_empty"
    run_cli(work, "export", *common_compete, "-o", str(out_empty), "--on-missing", "empty")
    epngs = sorted((out_empty / "rgba").glob("color_*.png"))
    check(len(epngs) == 6, f"empty 策略写出全部 6 帧（实际 {len(epngs)}）")
    for i in (1, 3, 5):
        _w, _h, _ct, px = read_png_rgba(out_empty / "rgba" / f"color_{i:04d}.png")
        nz = sum(1 for k in range(_w * _h) if px[k * 4 + 3] != 0)
        check(nz == 0, f"竞争缺失帧 C{i} 为全透明空帧（非零 alpha={nz}），序号保留")
    _w, _h, _ct, px0 = read_png_rgba(out_empty / "rgba" / "color_0000.png")
    check(any(px0[k * 4 + 3] != 0 for k in range(_w * _h)), "C0 正常帧仍有 alpha")

    # 宽容差下竞争失败帧改取后续遮罩（contended matched）
    out_tol = work / "compete_wide"
    run_cli(work, "check", *common_compete[:-2], "--tolerance", "0.06",
            "-o", str(out_tol), "--no-preview")
    rows_w = read_csv(out_tol / "timeline.csv")
    bw = {int(r["color_index"]): r for r in rows_w}
    check(bw[1]["status"] == "matched" and bw[1]["mask_index"] == "1"
          and bw[1]["contested"] == "true",
          "宽容差 0.06：C1 改配 M1 并标记 contested")

    # ---------- 4) 遮罩末尾提前结束 ----------
    targs = ["--color", str(T / "color.mp4"), "--mask", str(T / "mask.mov")]
    out_tf = work / "tail_fail"
    run_cli(work, "export", *targs, "-o", str(out_tf), expect_rc=2)
    rep = json.loads((out_tf / "report.json").read_text(encoding="utf-8"))
    check(rep["anomalies"]["tail_missing_color_frames"] == [4, 5, 6, 7],
          "末尾缺帧记录为 C4..C7")
    out_te = work / "tail_empty"
    run_cli(work, "export", *targs, "-o", str(out_te), "--on-missing", "empty")
    for i in range(8):
        _w, _h, _ct, px = read_png_rgba(out_te / "rgba" / f"color_{i:04d}.png")
        nz = sum(1 for k in range(_w * _h) if px[k * 4 + 3] != 0)
        if i < 4:
            check(nz > 0, f"tail C{i} 正常合成（非零 alpha={nz}）")
        else:
            check(nz == 0, f"tail C{i} 末尾缺遮罩 -> 全透明且保留序号")

    # ---------- 5) 遮罩多出整段 ----------
    out_ex = work / "extra_check"
    run_cli(work, "check", "--color", str(E / "color.mp4"), "--mask", str(E / "mask.mov"),
            "-o", str(out_ex))
    rep = json.loads((out_ex / "report.json").read_text(encoding="utf-8"))
    runs = rep["anomalies"]["extra_tail_mask_runs"]
    check(len(runs) == 1 and runs[0]["start_mask_index"] == 4
          and runs[0]["end_mask_index"] == 7 and runs[0]["count"] == 4,
          f"遮罩末尾多出整段 M4..M7（实际 {runs}）")
    rows = read_csv(out_ex / "mask_timeline.csv")
    check(sum(1 for r in rows if r["category"] == "extra_tail") == 4,
          "mask_timeline.csv 中 4 行标记 extra_tail")

    # ---------- 6) 遮罩早到 ----------
    out_he = work / "head_check"
    run_cli(work, "check", "--color", str(H / "color.mp4"), "--mask", str(H / "mask.mov"),
            "-o", str(out_he), "--mask-offset", "-0.07", "--tolerance", "0.05")
    rep = json.loads((out_he / "report.json").read_text(encoding="utf-8"))
    er = rep["anomalies"]["early_mask_runs"]
    check(len(er) == 1 and er[0]["start_mask_index"] == 0 and er[0]["end_mask_index"] == 1,
          f"遮罩早到段 M0..M1（实际 {er}）")

    # ---------- 7) 灰度范围 / 反相 ----------
    rl = ["--color", str(R / "color.mp4"), "--mask", str(R / "mask_limited.mov")]
    out_lim = work / "range_limited"
    run_cli(work, "export", *rl, "-o", str(out_lim), "--mask-range", "limited")
    _w, _h, _ct, px = read_png_rgba(out_lim / "rgba" / "color_0000.png")
    # 矩形主色像素 (x=20,y=50)；背景角点 (x=2,y=2)；内圆 (x=34,y=62)。
    check(px[(50 * 160 + 20) * 4 + 3] == 255, "limited: 灰 235 -> alpha 255")
    check(px[(2 * 160 + 2) * 4 + 3] == 0, "limited: 灰 16 -> alpha 0")
    check(abs(px[(62 * 160 + 34) * 4 + 3] - 130) <= 1, "limited: 灰 128 -> alpha ~130")
    out_full = work / "range_full"
    run_cli(work, "export", *rl, "-o", str(out_full), "--mask-range", "full")
    _w, _h, _ct, px = read_png_rgba(out_full / "rgba" / "color_0000.png")
    check(px[(50 * 160 + 20) * 4 + 3] == 235 and px[(2 * 160 + 2) * 4 + 3] == 16,
          "full: 灰度值原样映射 alpha（235/16）")
    out_inv = work / "invert"
    run_cli(work, "export", "--color", str(A / "color.mov"), "--mask", str(A / "mask.mov"),
            "-o", str(out_inv), "--invert")
    _w, _h, _ct, px = read_png_rgba(out_inv / "rgba" / "color_0000.png")
    check(px[(2 * 160 + 2) * 4 + 3] == 255 and px[(50 * 160 + 20) * 4 + 3] == 0,
          "invert: 黑底->不透明、白矩形->透明")

    # ---------- 8) 双 MP4 ----------
    out_mp4 = work / "mp4_pair"
    run_cli(work, "export", "--color", str(M / "color.mp4"), "--mask", str(M / "mask.mp4"),
            "-o", str(out_mp4))
    check(len(list((out_mp4 / "rgba").glob("*.png"))) == 6, "MP4+MP4 输入导出 6 帧")

    # ---------- 9) 报错 ----------
    p = run_cli(work, "check", "--color", str(A / "color.mov"),
                "--mask", str(B / "mask_64x48.mov"), "-o", str(work / "err_size"),
                expect_rc=2)
    check("尺寸不合" in p.stderr and "160x120" in p.stderr and "64x48" in p.stderr,
          "尺寸不合报错含两侧尺寸与路径")
    p = run_cli(work, "check", "--color", str(A / "color.mov"), "--mask", str(A / "mask.mov"),
                "-o", str(work / "err_range"), "--mask-range", "custom",
                "--mask-black", "235", "--mask-white", "16", expect_rc=2)
    check("灰度范围非法" in p.stderr and "235" in p.stderr and "16" in p.stderr,
          "灰度范围非法报错含端点取值")
    shared = work / "shared.csv"
    p = run_cli(work, "check", "--color", str(A / "color.mov"), "--mask", str(A / "mask.mov"),
                "-o", str(work / "err_ov"), "--timeline", str(shared),
                "--report", str(shared), "--no-preview", expect_rc=2)
    check("输出路径重叠" in p.stderr and str(shared.resolve()) in p.stderr,
          "输出路径重叠报错含冲突路径")
    p = run_cli(work, "check", "--color", str(work / "no_such_color.mp4"),
                "--mask", str(A / "mask.mov"), "-o", str(work / "err_missing"),
                "--no-preview", expect_rc=2)
    check("不存在" in p.stderr, "输入缺失报错可定位")
    p = run_cli(work, "check", "--color", str(A / "color.mov"), "--mask", str(A / "mask.mov"),
                "-o", str(work / "err_tol"), "--tolerance", "-0.1", "--no-preview",
                expect_rc=2)
    check("容差" in p.stderr, "非法容差报错")

    print(f"\n[selftest] 结果：{PASS} 通过 / {FAIL} 失败；产物留在 {base}")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
