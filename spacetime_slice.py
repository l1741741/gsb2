#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""时空切片（slit-scan）工具：把 MP4 中沿一条切线看到的内容铺成横向长图。

每列 = 切线在某个时刻看到的内容；行 = 切线上的取样点。
只依赖 Python 标准库 + 本机 ffmpeg/ffprobe，完全离线。

用法概览：
  # 整图（固定切线）
  python3 spacetime_slice.py slice in.mp4 --line 10 0 10 479 \
      --samples 480 --t0 0.0 --dt 0.04 --cols 250 --mode nearest --out long.png

  # 移动切线（关键时刻，端点随时间线性插值，关键时刻之外保持端点）
  python3 spacetime_slice.py slice in.mp4 \
      --key 0.0=10,0,10,479 --key 2.0=200,0,200,479 \
      --samples 480 --t0 0.0 --dt 0.04 --cols 100 --mode interp --out long.png

  # 小窗口：与整图共用同一列网格（同样的 --t0/--dt），按时间范围挑列，
  # 输出的列与整图对应列逐像素一致，映射表里保留全局列号。
  python3 spacetime_slice.py window in.mp4 --line 10 0 10 479 \
      --samples 480 --t0 0.0 --dt 0.04 --win-t0 2.0 --win-t1 4.0 --out win.png

  # 生成自检短片 / 跑自检
  python3 spacetime_slice.py make-test-video test.mp4
  python3 spacetime_slice.py selftest

时间模型（固定帧率）：
  帧 k 的显示时刻 = k / fps。
  nearest：k = round(t*fps)，k 落在 [0, N-1] 之外 => 整列透明。
  interp ：f = t*fps，k0=floor(f)，k1=k0+1，ratio=f-k0；
           f 落在 [0, N-1] 之外 => 整列透明（不在时间边缘重复末帧）。
坐标模型：
  图像坐标连续，x∈[0, W-1]，y∈[0, H-1] 内双线性插值；
  超出即透明像素（alpha=0），不夹取边缘。
输出：
  <out>                 RGBA 长 PNG（宽=列数，高=取样点数）
  <out>.columns.csv     每列：真实时间、参与帧号、插值比例、越界统计
  <out>.pixels.csv      每列每行：时刻、原图位置、插值比例、是否有效
  <out>.report.json     汇总：透明像素按"时间越界/图像越界"分别统计
"""

import argparse
import csv
import json
import math
import os
import subprocess
import sys
import tempfile
from fractions import Fraction


# ---------------------------------------------------------------- ffmpeg --

def run(cmd, **kw):
    return subprocess.run(cmd, check=True, **kw)


def probe_video(path):
    """返回 (width, height, fps: Fraction, nb_frames or None)。"""
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0",
         "-show_entries", "stream=width,height,r_frame_rate,avg_frame_rate,nb_frames",
         "-of", "json", path],
        check=True, capture_output=True, text=True).stdout
    st = json.loads(out)["streams"][0]
    w, h = int(st["width"]), int(st["height"])
    r = Fraction(st["r_frame_rate"])
    avg = Fraction(st.get("avg_frame_rate", st["r_frame_rate"]))
    if r != avg:
        print(f"警告：r_frame_rate={r} 与 avg_frame_rate={avg} 不一致，"
              f"本工具按固定帧率 {float(r)} fps 处理。", file=sys.stderr)
    nb = st.get("nb_frames")
    nb = int(nb) if nb and nb != "N/A" else None
    return w, h, r, nb


def decode_frames(path, w, h):
    """解码全部显示帧为 RGB24 bytes 列表（按显示顺序）。"""
    proc = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", path, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        check=True, capture_output=True)
    raw = proc.stdout
    sz = w * h * 3
    if len(raw) % sz != 0:
        raise RuntimeError(f"解码字节数 {len(raw)} 不是帧大小 {sz} 的整数倍")
    return [raw[i * sz:(i + 1) * sz] for i in range(len(raw) // sz)]


def write_png_rgba(path, w, h, rgba):
    """用本机 ffmpeg 把 RGBA 原始字节写成 PNG。"""
    run(["ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgba",
         "-s", f"{w}x{h}", "-i", "-", path], input=rgba)


# ------------------------------------------------------------- 取样核心 --

def sample_frame(frame, w, h, x, y):
    """连续图像坐标双线性取样。越界返回 None（调用方给透明像素）。"""
    if x < 0.0 or y < 0.0 or x > w - 1 or y > h - 1:
        return None
    ix = int(math.floor(x))
    iy = int(math.floor(y))
    fx = x - ix
    fy = y - iy
    jx = ix + 1 if ix + 1 <= w - 1 else ix
    jy = iy + 1 if iy + 1 <= h - 1 else iy
    i00 = (iy * w + ix) * 3
    i10 = (iy * w + jx) * 3
    i01 = (jy * w + ix) * 3
    i11 = (jy * w + jx) * 3
    out = []
    for c in range(3):
        v = (frame[i00 + c] * (1 - fx) * (1 - fy) + frame[i10 + c] * fx * (1 - fy) +
             frame[i01 + c] * (1 - fx) * fy + frame[i11 + c] * fx * fy)
        out.append(int(round(v)))
    return out


def parse_keys(key_strs):
    """解析 --key t=x0,y0,x1,y1，返回按时间排序的 [(t,(x0,y0,x1,y1)), ...]。"""
    keys = []
    for ks in key_strs:
        t_str, _, coords = ks.partition("=")
        vals = [float(v) for v in coords.split(",")]
        if len(vals) != 4:
            raise ValueError(f"--key 需要 4 个坐标：{ks}")
        keys.append((float(t_str), tuple(vals)))
    keys.sort(key=lambda k: k[0])
    if not keys:
        raise ValueError("至少需要一个 --key")
    return keys


def line_at(keys, t):
    """时刻 t 的切线端点：关键时刻之间线性插值，范围之外保持端点。"""
    if t <= keys[0][0]:
        return keys[0][1]
    if t >= keys[-1][0]:
        return keys[-1][1]
    for (t0, l0), (t1, l1) in zip(keys, keys[1:]):
        if t0 <= t <= t1:
            r = (t - t0) / (t1 - t0)
            return tuple(a + (b - a) * r for a, b in zip(l0, l1))
    return keys[-1][1]  # pragma: no cover


def column_frames(t, fps, nframes, mode):
    """返回 (frame_lo, frame_hi, ratio, time_valid)。越界不夹取。"""
    f = t * fps
    if mode == "nearest":
        k = int(math.floor(f + 0.5))
        return k, k, 0.0, 0 <= k <= nframes - 1
    k0 = int(math.floor(f))
    k1 = k0 + 1
    ratio = f - k0
    valid = 0 <= k0 and k1 <= nframes - 1
    return k0, k1, ratio, valid


# ------------------------------------------------------------- 切片主流程 --

def build_slice(frames, w, h, fps, keys, samples, columns, mode):
    """columns: [(全局列号, 时刻), ...]。

    返回 (rgba bytearray, column_rows, pixel_rows, report)。
    图像行 r 对应切线参数 s = r/(samples-1)，取样点数与切线方向无关。
    """
    nframes = len(frames)
    ncols = len(columns)
    rgba = bytearray(ncols * samples * 4)
    column_rows = []
    pixel_rows = []
    n_out_time = 0
    n_out_image = 0

    for ci, (gcol, t) in enumerate(columns):
        flo, fhi, ratio, tvalid = column_frames(t, fps, nframes, mode)
        x0, y0, x1, y1 = line_at(keys, t)
        col_out_time = 0
        col_out_image = 0
        for r in range(samples):
            s = r / (samples - 1) if samples > 1 else 0.0
            x = x0 + (x1 - x0) * s
            y = y0 + (y1 - y0) * s
            in_image = 0.0 <= x <= w - 1 and 0.0 <= y <= h - 1
            px = (r * ncols + ci) * 4
            if not tvalid:
                col_out_time += 1
                rgba[px:px + 4] = b"\x00\x00\x00\x00"
            elif not in_image:
                col_out_image += 1
                rgba[px:px + 4] = b"\x00\x00\x00\x00"
            else:
                if mode == "nearest" or ratio == 0.0:
                    rgb = sample_frame(frames[flo], w, h, x, y)
                else:
                    a = sample_frame(frames[flo], w, h, x, y)
                    b = sample_frame(frames[fhi], w, h, x, y)
                    rgb = [int(round(av * (1 - ratio) + bv * ratio))
                           for av, bv in zip(a, b)]
                rgba[px:px + 4] = bytes((rgb[0], rgb[1], rgb[2], 255))
            pixel_rows.append({
                "col": gcol, "row": r, "time_sec": f"{t:.6f}", "s": f"{s:.6f}",
                "x_img": f"{x:.4f}", "y_img": f"{y:.4f}",
                "in_image": int(in_image), "time_valid": int(tvalid),
                "frame_lo": flo, "frame_hi": fhi,
                "interp_ratio": f"{ratio:.6f}",
            })
        n_out_time += col_out_time
        n_out_image += col_out_image
        column_rows.append({
            "col": gcol, "time_sec": f"{t:.6f}", "mode": mode,
            "frame_lo": flo, "frame_hi": fhi,
            "interp_ratio": f"{ratio:.6f}", "time_valid": int(tvalid),
            "line_x0": f"{x0:.4f}", "line_y0": f"{y0:.4f}",
            "line_x1": f"{x1:.4f}", "line_y1": f"{y1:.4f}",
            "transparent_out_of_time": col_out_time,
            "transparent_out_of_image": col_out_image,
        })

    total = ncols * samples
    report = {
        "mode": mode, "samples_per_column": samples, "columns": ncols,
        "fps": float(fps), "frames_in_video": nframes,
        "image_size": [w, h],
        "total_pixels": total,
        "valid_pixels": total - n_out_time - n_out_image,
        "transparent_out_of_time": n_out_time,
        "transparent_out_of_image": n_out_image,
    }
    return rgba, column_rows, pixel_rows, report


def write_outputs(out_png, rgba, ncols, samples, column_rows, pixel_rows, report):
    write_png_rgba(out_png, ncols, samples, bytes(rgba))
    col_csv = out_png + ".columns.csv"
    pix_csv = out_png + ".pixels.csv"
    rep_json = out_png + ".report.json"
    with open(col_csv, "w", newline="") as f:
        wcsv = csv.DictWriter(f, fieldnames=list(column_rows[0].keys()))
        wcsv.writeheader()
        wcsv.writerows(column_rows)
    with open(pix_csv, "w", newline="") as f:
        wcsv = csv.DictWriter(f, fieldnames=list(pixel_rows[0].keys()))
        wcsv.writeheader()
        wcsv.writerows(pixel_rows)
    with open(rep_json, "w") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    return col_csv, pix_csv, rep_json


def cmd_slice(args, window=False):
    w, h, fps, _ = probe_video(args.input)
    frames = decode_frames(args.input, w, h)
    keys = parse_keys(args.key) if args.key else [(0.0, tuple(args.line))]
    dt = args.dt
    if window:
        lo, hi = sorted((args.win_t0, args.win_t1))
        # 与整图共用同一列网格：t = t0 + c*dt，只挑落在窗口内的列
        c0 = math.ceil((lo - args.t0) / dt - 1e-9)
        c1 = math.floor((hi - args.t0) / dt + 1e-9)
        columns = [(c, args.t0 + c * dt) for c in range(c0, c1 + 1)]
        if not columns:
            raise SystemExit("窗口内没有列，请检查 --win-t0/--win-t1 与 --t0/--dt")
    else:
        columns = [(c, args.t0 + c * dt) for c in range(args.cols)]
    rgba, column_rows, pixel_rows, report = build_slice(
        frames, w, h, fps, keys, args.samples, columns, args.mode)
    report.update({
        "input": os.path.abspath(args.input),
        "t0": args.t0, "dt": dt,
        "global_col_range": [columns[0][0], columns[-1][0]],
        "window": [args.win_t0, args.win_t1] if window else None,
    })
    col_csv, pix_csv, rep_json = write_outputs(
        args.out, rgba, len(columns), args.samples, column_rows, pixel_rows, report)
    print(f"PNG    : {args.out}  ({len(columns)}x{args.samples}, RGBA)")
    print(f"列映射 : {col_csv}")
    print(f"像素映射: {pix_csv}")
    print(f"报告   : {rep_json}")
    print(json.dumps({k: report[k] for k in
                      ("total_pixels", "valid_pixels",
                       "transparent_out_of_time", "transparent_out_of_image")},
                     ensure_ascii=False))


# ------------------------------------------------------------- 自检短片 --

TEST_W, TEST_H, TEST_FPS, TEST_N = 64, 48, 10, 30
STRIPE_A_W = 4          # 亮纹 A：竖条，宽 4px，每帧右移 2px，起始 x=2
STRIPE_A_DX = 2
STRIPE_B_FRAME = 15     # 亮纹 B：横条，只在第 15 帧出现
STRIPE_B_Y0, STRIPE_B_Y1 = 20, 23


def make_test_frames():
    """帧 k：黑底 + 竖亮纹 A（白，随帧横移）+ 仅第 15 帧的横亮纹 B（灰 200）。"""
    frames = []
    for k in range(TEST_N):
        buf = bytearray(TEST_W * TEST_H * 3)
        xa0 = 2 + STRIPE_A_DX * k
        for y in range(TEST_H):
            for x in range(xa0, min(xa0 + STRIPE_A_W, TEST_W)):
                i = (y * TEST_W + x) * 3
                buf[i:i + 3] = b"\xff\xff\xff"
        if k == STRIPE_B_FRAME:
            for y in range(STRIPE_B_Y0, STRIPE_B_Y1 + 1):
                for x in range(TEST_W):
                    i = (y * TEST_W + x) * 3
                    buf[i:i + 3] = b"\xc8\xc8\xc8"
        frames.append(bytes(buf))
    return frames


def cmd_make_test_video(args):
    frames = make_test_frames()
    raw = b"".join(frames)
    # yuv444p + qp 0：尽量避免色度抽样与量化损伤，便于精确校验
    run(["ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24",
         "-s", f"{TEST_W}x{TEST_H}", "-r", str(TEST_FPS), "-i", "-",
         "-c:v", "libx264", "-pix_fmt", "yuv444p", "-qp", "0", args.out],
        input=raw)
    print(f"已生成 {args.out}：{TEST_W}x{TEST_H} @{TEST_FPS}fps 共 {TEST_N} 帧；"
          f"亮纹A 竖条宽{STRIPE_A_W}px 每帧右移{STRIPE_A_DX}px；"
          f"亮纹B 横条 y={STRIPE_B_Y0}..{STRIPE_B_Y1} 仅第 {STRIPE_B_FRAME} 帧")


# ----------------------------------------------------------------- 自检 --

def read_png_rgba(path):
    """用 ffmpeg 把 PNG 读回 RGBA 原始字节，返回 (w, h, bytes)。"""
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0",
         "-show_entries", "stream=width,height", "-of", "json", path],
        check=True, capture_output=True, text=True).stdout
    st = json.loads(out)["streams"][0]
    w, h = int(st["width"]), int(st["height"])
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", path, "-f", "rawvideo", "-pix_fmt", "rgba", "-"],
        check=True, capture_output=True).stdout
    assert len(raw) == w * h * 4, "PNG 读回大小不符"
    return w, h, raw


def px(raw, ncols, col, row):
    i = (row * ncols + col) * 4
    return raw[i], raw[i + 1], raw[i + 2], raw[i + 3]


def cmd_selftest(_args):
    tmp = tempfile.mkdtemp(prefix="sts_")
    mp4 = os.path.join(tmp, "test.mp4")
    ns = argparse.Namespace(out=mp4)
    cmd_make_test_video(ns)

    w, h, fps, _ = probe_video(mp4)
    assert (w, h, fps) == (TEST_W, TEST_H, Fraction(TEST_FPS)), "探测结果不符"
    frames = decode_frames(mp4, w, h)
    assert len(frames) == TEST_N, f"帧数 {len(frames)} != {TEST_N}"
    # 编码往返后允许小误差
    TOL = 4

    def bright(v, lo):
        return v >= lo - TOL

    checks = []

    def check(name, cond, detail=""):
        checks.append((name, cond, detail))
        print(("PASS " if cond else "FAIL ") + name + (f"  {detail}" if detail else ""))

    # ---- 1. 固定竖切线 nearest：亮纹 A 应在列 13、14 出现 -----------------
    # 亮纹 A 覆盖 x∈[2+2k, 5+2k]；切线 x=30 => k∈{13,14}
    keys = [(0.0, (30.0, 0.0, 30.0, TEST_H - 1.0))]
    cols = [(c, c / TEST_FPS) for c in range(TEST_N)]
    rgba, colrows, pixrows, rep = build_slice(
        frames, w, h, fps, keys, TEST_H, cols, "nearest")
    hit = [c["col"] for c in colrows
           if px(rgba, TEST_N, c["col"], 10)[0] > 200]
    check("固定竖切线 nearest 亮纹A列号", hit == [13, 14], f"hit={hit}")
    # 亮纹 B 只在第 15 帧 => 列 15 的 y=20..23 亮；同列 y=10 应暗
    # （此时亮纹A 已移到 x=32..35，切线 x=30 上看不到），证明亮来自 B 而非 A
    check("亮纹B 只在列15", px(rgba, TEST_N, 15, 21)[0] > 150 and
          px(rgba, TEST_N, 15, 10)[0] < 50 and
          px(rgba, TEST_N, 14, 21)[0] > 200)  # 列14行21的亮来自竖纹A
    check("亮纹B 行范围", all(
        px(rgba, TEST_N, 15, y)[0] > 150 for y in range(20, 24)) and
        px(rgba, TEST_N, 15, 19)[0] < 50 and px(rgba, TEST_N, 15, 24)[0] < 50)
    check("nearest 无透明", rep["transparent_out_of_time"] == 0 and
          rep["transparent_out_of_image"] == 0, json.dumps(rep))

    # ---- 2. 半帧查询 interp：t=14.5/fps 应混合帧 14、15 ------------------
    keys2 = [(0.0, (30.0, 0.0, 30.0, TEST_H - 1.0))]
    cols2 = [(0, 14.5 / TEST_FPS)]
    rgba2, colrows2, _, rep2 = build_slice(
        frames, w, h, fps, keys2, TEST_H, cols2, "interp")
    c0 = colrows2[0]
    check("半帧参与帧号", c0["frame_lo"] == 14 and c0["frame_hi"] == 15 and
          abs(float(c0["interp_ratio"]) - 0.5) < 1e-6,
          f"lo={c0['frame_lo']} hi={c0['frame_hi']} r={c0['interp_ratio']}")
    # 帧14亮纹A在 x=30..33，帧15在 x=32..35；切线 x=30：帧14白、帧15黑 => 半亮
    v = px(rgba2, 1, 0, 10)[0]
    check("半帧亮度约一半", 100 < v < 160, f"v={v}")
    # 亮纹B 在半帧处约一半亮度：另取 x=10 的切线避开亮纹A
    # （帧14/15 亮纹A 在 x>=30），帧15 灰200 与帧14 黑 混合 => 约100
    keys2b = [(0.0, (10.0, 0.0, 10.0, TEST_H - 1.0))]
    rgba2b, _, _, _ = build_slice(
        frames, w, h, fps, keys2b, TEST_H, cols2, "interp")
    vb = px(rgba2b, 1, 0, 21)[0]
    check("半帧亮纹B约一半", 80 < vb < 130, f"vb={vb}")

    # ---- 3. 斜切线：取样数与方向无关，亮带位置符合几何 -------------------
    # 斜线 (0,0)->(63,47)，samples=48；亮纹A 在帧k 中心 x=3.5+2k，
    # 与斜线交于 y = 47/63 * x => 行 r = s*47 = y（近似）
    keys3 = [(0.0, (0.0, 0.0, 63.0, 47.0))]
    rgba3, colrows3, _, rep3 = build_slice(
        frames, w, h, fps, keys3, 48, cols, "nearest")
    check("斜切线列数行数不变", rep3["samples_per_column"] == 48 and
          rep3["columns"] == TEST_N)
    # 帧 10：亮纹A x∈[22,25]，斜线上 y≈47/63*23.5≈17.5 => 行 17 或 18 应亮
    band = [r for r in range(48) if px(rgba3, TEST_N, 10, r)[0] > 200]
    check("斜切线亮带行位置", band and min(band) >= 16 and max(band) <= 20,
          f"band={band}")
    # 竖线 (10,0)->(10,47) 与横线 (0,10)->(63,10) 各 48 点：取样量不随方向变
    for ln in ((10.0, 0.0, 10.0, 47.0), (0.0, 10.0, 63.0, 10.0)):
        _, _, _, repd = build_slice(frames, w, h, fps, [(0.0, ln)], 48,
                                    [(0, 0.0)], "nearest")
        check(f"方向无关取样量 {ln}", repd["samples_per_column"] == 48)

    # ---- 4. 部分伸出图界的切线：越界行透明且计数正确 ---------------------
    # 线 (-20,10)->(43,10)，samples=64：x<0 当 s<20/63 => 行 0..19 共 20 行
    keys4 = [(0.0, (-20.0, 10.0, 43.0, 10.0))]
    rgba4, _, pix4, rep4 = build_slice(
        frames, w, h, fps, keys4, 64, [(0, 10 / TEST_FPS)], "nearest")
    check("图界外透明计数", rep4["transparent_out_of_image"] == 20 and
          rep4["transparent_out_of_time"] == 0, json.dumps(rep4))
    check("图界外 alpha=0", all(px(rgba4, 1, 0, r)[3] == 0 for r in range(20)) and
          all(px(rgba4, 1, 0, r)[3] == 255 for r in range(20, 64)))
    # 像素映射可反查：行 19 的 x 应 <0，行 20 的 x 应 >=0
    p19 = next(p for p in pix4 if p["row"] == 19)
    p20 = next(p for p in pix4 if p["row"] == 20)
    check("像素映射反查坐标", float(p19["x_img"]) < 0 <= float(p20["x_img"]),
          f"x19={p19['x_img']} x20={p20['x_img']}")

    # ---- 5. 时间越界：t0=-0.2 => 前两列整列透明，不重复末帧 --------------
    cols5 = [(c, -0.2 + c / TEST_FPS) for c in range(6)]
    rgba5, colrows5, _, rep5 = build_slice(
        frames, w, h, fps, keys, TEST_H, cols5, "nearest")
    check("时间越界透明计数", rep5["transparent_out_of_time"] == 2 * TEST_H,
          json.dumps(rep5))
    check("时间越界列透明", all(px(rgba5, 6, c, r)[3] == 0
                                for c in (0, 1) for r in (0, 24, 47)) and
          px(rgba5, 6, 2, 24)[3] == 255)
    check("时间越界帧号不夹取", colrows5[0]["frame_lo"] == -2 and
          colrows5[1]["frame_lo"] == -1 and colrows5[0]["time_valid"] == 0)
    # interp 模式末尾：t 超过 (N-1)/fps 也透明
    cols5b = [(0, (TEST_N - 0.5) / TEST_FPS)]
    _, colrows5b, _, rep5b = build_slice(
        frames, w, h, fps, keys, TEST_H, cols5b, "interp")
    check("interp 末尾不重复末帧", rep5b["transparent_out_of_time"] == TEST_H and
          colrows5b[0]["time_valid"] == 0)

    # ---- 6. 移动切线：关键时刻插值端点 -----------------------------------
    keys6 = [(0.0, (0.0, 0.0, 0.0, 47.0)), (2.0, (40.0, 0.0, 40.0, 47.0))]
    _, colrows6, _, _ = build_slice(
        frames, w, h, fps, keys6, 48, [(0, 1.0)], "nearest")
    check("移动切线端点插值", abs(float(colrows6[0]["line_x0"]) - 20.0) < 1e-6,
          f"x0={colrows6[0]['line_x0']}")
    # 换切线验证先后次序：竖切线 x=20 与 x=40 看到亮纹A的列应不同且递增
    def band_cols(lx):
        ra, cr, _, _ = build_slice(frames, w, h, fps,
                                   [(0.0, (lx, 0.0, lx, 47.0))], 48, cols, "nearest")
        return [c["col"] for c in cr if px(ra, TEST_N, c["col"], 10)[0] > 200]
    b20, b40 = band_cols(20.0), band_cols(40.0)
    check("换切线验证先后次序", b20 and b40 and max(b20) < min(b40),
          f"x=20:{b20} x=40:{b40}")

    # ---- 7. 整图 vs 小窗口：同一列网格下对应列逐像素一致 -----------------
    full_cols = [(c, c / TEST_FPS) for c in range(TEST_N)]
    rgbaF, colF, _, _ = build_slice(frames, w, h, fps, keys, TEST_H,
                                    full_cols, "nearest")
    win_cols = [(c, c / TEST_FPS) for c in range(5, 11)]
    rgbaW, colW, _, _ = build_slice(frames, w, h, fps, keys, TEST_H,
                                    win_cols, "nearest")
    same = all(px(rgbaW, 6, i, r) == px(rgbaF, TEST_N, 5 + i, r)
               for i in range(6) for r in range(TEST_H))
    check("小窗口与整图对应列一致", same)
    check("窗口保留全局列号", [c["col"] for c in colW] == list(range(5, 11)))

    # ---- 8. 端到端：slice/window 子命令写文件并读回 ----------------------
    out_full = os.path.join(tmp, "full.png")
    out_win = os.path.join(tmp, "win.png")
    cmd_slice(argparse.Namespace(
        input=mp4, line=[30.0, 0.0, 30.0, 47.0], key=None, samples=48,
        t0=0.0, dt=0.1, cols=30, mode="nearest", out=out_full))
    cmd_slice(argparse.Namespace(
        input=mp4, line=[30.0, 0.0, 30.0, 47.0], key=None, samples=48,
        t0=0.0, dt=0.1, win_t0=0.5, win_t1=1.0, mode="nearest", out=out_win),
        window=True)
    wf, hf, rawf = read_png_rgba(out_full)
    ww, hw, raww = read_png_rgba(out_win)
    check("端到端 PNG 尺寸", (wf, hf, ww, hw) == (30, 48, 6, 48),
          f"full={wf}x{hf} win={ww}x{hw}")
    check("端到端窗口列一致", all(
        px(raww, ww, i, r) == px(rawf, wf, 5 + i, r)
        for i in range(ww) for r in range(hw)))
    with open(out_full + ".columns.csv") as f:
        rows = list(csv.DictReader(f))
    check("列映射导出帧号", rows[13]["frame_lo"] == "13" and
          rows[13]["time_sec"].startswith("1.3"))
    with open(out_full + ".report.json") as f:
        repf = json.load(f)
    check("报告分别统计", repf["transparent_out_of_time"] == 0 and
          repf["transparent_out_of_image"] == 0 and
          repf["valid_pixels"] == repf["total_pixels"])

    n_fail = sum(1 for _, c, _ in checks if not c)
    print(f"\n自检完成：{len(checks) - n_fail}/{len(checks)} 通过，临时目录 {tmp}")
    if n_fail:
        raise SystemExit(1)


# ------------------------------------------------------------------ CLI --

def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    def add_slice_args(p, window=False):
        p.add_argument("input", help="输入 MP4（固定帧率）")
        g = p.add_mutually_exclusive_group()
        g.add_argument("--line", nargs=4, type=float,
                       metavar=("X0", "Y0", "X1", "Y1"), help="固定切线两端点")
        g.add_argument("--key", action="append",
                       help="移动切线关键时刻，格式 t=x0,y0,x1,y1，可多次")
        p.add_argument("--samples", type=int, required=True,
                       help="切线上取样点数（=图像高度，与方向无关）")
        p.add_argument("--t0", type=float, required=True, help="第 0 列时刻（秒）")
        p.add_argument("--dt", type=float, required=True, help="每列时间步长（秒）")
        if window:
            p.add_argument("--win-t0", type=float, required=True, help="窗口起始时刻")
            p.add_argument("--win-t1", type=float, required=True, help="窗口结束时刻")
        else:
            p.add_argument("--cols", type=int, required=True, help="列数（时间宽度）")
        p.add_argument("--mode", choices=["nearest", "interp"], default="nearest",
                       help="最近帧 / 相邻帧插值")
        p.add_argument("--out", required=True, help="输出 PNG 路径")

    p_slice = sub.add_parser("slice", help="生成整幅时空长图")
    add_slice_args(p_slice)
    p_win = sub.add_parser("window", help="按时间窗口生成（与整图同列网格）")
    add_slice_args(p_win, window=True)
    p_mk = sub.add_parser("make-test-video", help="生成自检短片")
    p_mk.add_argument("out", help="输出 MP4 路径")
    sub.add_parser("selftest", help="生成短片并运行全部自检")

    args = ap.parse_args()
    if args.cmd == "slice":
        if not args.line and not args.key:
            ap.error("需要 --line 或 --key")
        cmd_slice(args)
    elif args.cmd == "window":
        if not args.line and not args.key:
            ap.error("需要 --line 或 --key")
        cmd_slice(args, window=True)
    elif args.cmd == "make-test-video":
        cmd_make_test_video(args)
    elif args.cmd == "selftest":
        cmd_selftest(args)


if __name__ == "__main__":
    main()
