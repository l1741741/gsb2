#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
vmatch — 本地宣传片素材镜头索引与比对工具

用途: 把一段被放大/加边框/重压过的工作拷贝认回库里的原镜头,
      给出原文件中的起止位置和同帧缩略图, 供素材管理员核对授权范围。

原理:
  * 索引与查询统一按 SAMPLE_FPS 抽帧, 缩到 64x36 灰度小图;
  * 自动裁掉固定黑边(letterbox), 对内容区重采样到 16x16 计算感知哈希
    (256bit aHash)并记录内容区平均亮度;
  * 比对时按 (库时刻 - 查询时刻) 的恒定偏移聚类, 连续命中构成片段;
    偏移发生跳变即视为另一段来源(可识别拼接);
    同一段查询命中多个不相邻的库区间 -> 报多个候选(重复镜头);
    命中位置连成一片宽 band -> 画面几乎静止, 报时间置信度不足。

仅依赖 Python 标准库 + 本机 ffmpeg/ffprobe。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sqlite3
import statistics
import subprocess
import sys
import time
from collections import defaultdict

# ---------------- 参数(取样精度说明见 README) ----------------
SAMPLE_FPS = 2                       # 抽帧率: 每 0.5s 一个样本
DT = 1.0 / SAMPLE_FPS                # 采样间隔(秒)
SMALL_W, SMALL_H = 64, 36            # 采样小图尺寸
HASH_COLS = 17                       # dHash 采样列数(横向比较 -> 16 bit/行)
HASH_ROWS = 16                       # dHash 行数 -> 共 256 bit
MASK_N = 8                           # 亮/暗结构掩码 8x8 -> 各 64 bit
HASH_BITS = HASH_ROWS * 16 + 2 * MASK_N * MASK_N   # 384 bit
MATCH_MAX_DIST = 36                  # 汉明距离阈值(共 384 bit; 实测真匹配≤32, 无关≥139)
MEAN_DIFF_MAX = 28                   # 内容区平均亮度差阈值(0-255)
MIN_RUN_SAMPLES = 3                  # 构成片段的最少命中样本数
BLACK_LEVEL = 22                     # 黑边判定亮度阈值
MAX_BORDER = 0.45                    # 单边最多裁掉的画面比例
STATIC_GAP = 1.0                     # 判定"静止带"的库时间间隔(秒)
BOUND_TOL = 1.0                      # 对外说明的起止误差(秒), 见 README

FFMPEG = os.environ.get("VMATCH_FFMPEG", "ffmpeg")
FFPROBE = os.environ.get("VMATCH_FFPROBE", "ffprobe")

DEFAULT_DB = os.path.join(".vmatch", "index.db")


# ---------------- ffmpeg 交互 ----------------
def probe(path):
    out = subprocess.run(
        [FFPROBE, "-v", "error", "-select_streams", "v:0",
         "-show_entries", "stream=avg_frame_rate,width,height",
         "-show_entries", "format=duration", "-of", "json", path],
        capture_output=True, text=True, check=True).stdout
    j = json.loads(out)
    st = j["streams"][0]
    return {
        "fps": st.get("avg_frame_rate", "0/0"),
        "width": st["width"],
        "height": st["height"],
        "duration": float(j["format"].get("duration", 0) or 0),
    }


def _read_exact(stream, n):
    chunks, got = [], 0
    while got < n:
        c = stream.read(n - got)
        if not c:
            break
        chunks.append(c)
        got += len(c)
    return b"".join(chunks) if got == n else None


def iter_sampled_frames(path):
    """按 SAMPLE_FPS 抽帧并缩到 64x36 灰度, yield (idx, bytes)。"""
    cmd = [FFMPEG, "-v", "error", "-i", path,
           "-vf", f"fps={SAMPLE_FPS},scale={SMALL_W}:{SMALL_H}:flags=bilinear,format=gray",
           "-f", "rawvideo", "-"]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL)
    sz = SMALL_W * SMALL_H
    idx = 0
    while True:
        buf = _read_exact(proc.stdout, sz)
        if buf is None:
            break
        yield idx, buf
        idx += 1
    proc.wait()


def extract_frame_jpg(video, t, out_path):
    subprocess.run([FFMPEG, "-y", "-v", "error",
                    "-ss", f"{max(0.0, t):.3f}", "-i", video,
                    "-frames:v", "1", "-q:v", "3", out_path],
                   check=True)


# ---------------- 感知哈希 ----------------
def _content_bbox(buf):
    """检测固定黑边, 返回内容区 (x0, y0, x1, x1)。全黑帧返回 None。"""
    rows = [sum(buf[y * SMALL_W:(y + 1) * SMALL_W]) / SMALL_W
            for y in range(SMALL_H)]
    cols = [sum(buf[x::SMALL_W]) / SMALL_H for x in range(SMALL_W)]
    max_y = int(SMALL_H * MAX_BORDER)
    max_x = int(SMALL_W * MAX_BORDER)
    top = 0
    while top < max_y and rows[top] < BLACK_LEVEL:
        top += 1
    bot = SMALL_H
    while bot > SMALL_H - max_y and rows[bot - 1] < BLACK_LEVEL:
        bot -= 1
    left = 0
    while left < max_x and cols[left] < BLACK_LEVEL:
        left += 1
    right = SMALL_W
    while right > SMALL_W - max_x and cols[right - 1] < BLACK_LEVEL:
        right -= 1
    if right - left < 8 or bot - top < 8:
        return None
    return left, top, right, bot


def _bilinear(buf, fx, fy):
    x = min(int(fx), SMALL_W - 2)
    y = min(int(fy), SMALL_H - 2)
    dx, dy = fx - x, fy - y
    a = buf[y * SMALL_W + x]
    b = buf[y * SMALL_W + x + 1]
    c = buf[(y + 1) * SMALL_W + x]
    d = buf[(y + 1) * SMALL_W + x + 1]
    return a * (1 - dx) * (1 - dy) + b * dx * (1 - dy) \
        + c * (1 - dx) * dy + d * dx * dy


def hash_frame(buf):
    """64x36 灰度小图 -> (hash_int, mean, blank)。

    哈希 = 横向 dHash(256bit, 边缘结构, 与整体亮度无关)
         + 亮结构掩码(64bit) + 暗结构掩码(64bit), 共 384 bit。
    对"平背景 + 若干色块"和自然画面都稳定。"""
    bbox = _content_bbox(buf)
    if bbox is None:
        return 0, 0, 1  # 全黑/无内容帧
    x0, y0, x1, y1 = bbox
    w, h = x1 - x0, y1 - y0
    bits = 0
    for j in range(HASH_ROWS):
        fy = y0 + (j + 0.5) * h / HASH_ROWS
        row = [_bilinear(buf, x0 + (i + 0.5) * w / HASH_COLS, fy)
               for i in range(HASH_COLS)]
        for i in range(HASH_COLS - 1):
            bits = (bits << 1) | (1 if row[i + 1] > row[i] else 0)
    pm = [_bilinear(buf,
                    x0 + (i + 0.5) * w / MASK_N,
                    y0 + (j + 0.5) * h / MASK_N)
          for j in range(MASK_N) for i in range(MASK_N)]
    m = sum(pm) / len(pm)
    if bits.bit_count() < 8:
        # 近似纯色帧: 哈希恒为 0, 只与同类帧比平均亮度,
        # 避免"全零哈希"成为匹配枢纽
        return 0, int(round(m)), 0
    sd = (sum((v - m) ** 2 for v in pm) / len(pm)) ** 0.5
    for v in pm:
        bits = (bits << 1) | (1 if v > m + 0.5 * sd else 0)
    for v in pm:
        bits = (bits << 1) | (1 if v < m - 0.5 * sd else 0)
    return bits, int(round(m)), 0


# ---------------- 索引库 ----------------
SCHEMA = """
CREATE TABLE IF NOT EXISTS files(
  id INTEGER PRIMARY KEY,
  path TEXT UNIQUE NOT NULL,
  fingerprint TEXT NOT NULL,
  size INTEGER, mtime REAL,
  fps TEXT, duration REAL, width INTEGER, height INTEGER,
  indexed_at TEXT);
CREATE TABLE IF NOT EXISTS frames(
  file_id INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  t REAL NOT NULL,
  hash BLOB NOT NULL,
  mean INTEGER NOT NULL,
  blank INTEGER NOT NULL,
  PRIMARY KEY(file_id, idx));
"""


def open_db(path):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    db = sqlite3.connect(path)
    db.executescript(SCHEMA)
    return db


def fingerprint(path):
    h = hashlib.sha1()
    size = os.path.getsize(path)
    h.update(str(size).encode())
    with open(path, "rb") as f:
        h.update(f.read(65536))
        if size > 65536:
            f.seek(max(0, size - 65536))
            h.update(f.read(65536))
    return h.hexdigest()


def index_add(db, paths, force=False):
    for p in paths:
        ap = os.path.abspath(p)
        if not os.path.isfile(ap):
            print(f"!! 文件不存在: {ap}")
            continue
        fp = fingerprint(ap)
        row = db.execute("SELECT id, fingerprint FROM files WHERE path=?",
                         (ap,)).fetchone()
        if row and row[1] == fp and not force:
            print(f"-- 未变化, 跳过: {ap}")
            continue
        if row:
            # 文件已被替换: 删除旧条目, 旧版本的匹配随之失效
            db.execute("DELETE FROM frames WHERE file_id=?", (row[0],))
            db.execute("DELETE FROM files WHERE id=?", (row[0],))
            print(f"** 文件已替换, 重建索引条目: {ap}")
        st = os.stat(ap)
        info = probe(ap)
        cur = db.execute(
            "INSERT INTO files(path,fingerprint,size,mtime,fps,duration,"
            "width,height,indexed_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (ap, fp, st.st_size, st.st_mtime, info["fps"], info["duration"],
             info["width"], info["height"],
             time.strftime("%Y-%m-%d %H:%M:%S")))
        fid = cur.lastrowid
        n = 0
        for idx, buf in iter_sampled_frames(ap):
            hbits, mean, blank = hash_frame(buf)
            db.execute("INSERT INTO frames VALUES(?,?,?,?,?,?)",
                       (fid, idx, idx * DT, hbits.to_bytes(48, "big"),
                        mean, blank))
            n += 1
        db.commit()
        print(f"OK 已索引 {ap}: {n} 个采样帧 "
              f"(时长 {info['duration']:.1f}s, {info['width']}x{info['height']}, "
              f"fps={info['fps']})")


def index_remove(db, paths):
    for p in paths:
        ap = os.path.abspath(p)
        row = db.execute("SELECT id FROM files WHERE path=?", (ap,)).fetchone()
        if not row:
            print(f"-- 库中无此文件: {ap}")
            continue
        db.execute("DELETE FROM frames WHERE file_id=?", (row[0],))
        db.execute("DELETE FROM files WHERE id=?", (row[0],))
        db.commit()
        print(f"OK 已移除: {ap}")


def index_list(db):
    rows = db.execute(
        "SELECT f.id, f.path, f.duration, f.width, f.height, f.fps, "
        "       (SELECT COUNT(*) FROM frames WHERE file_id=f.id) "
        "FROM files f ORDER BY f.path").fetchall()
    if not rows:
        print("(索引为空)")
        return
    for fid, path, dur, w, h, fps, n in rows:
        print(f"[{fid}] {path}\n     {dur:.1f}s {w}x{h} fps={fps} 采样帧={n}")


# ---------------- 比对 ----------------
class Seg:
    __slots__ = ("fid", "q0", "q1", "lib0", "lib1", "dist", "n",
                 "static", "band")

    def __init__(self, fid, q0, q1, lib0, lib1, dist, n):
        self.fid, self.q0, self.q1 = fid, q0, q1
        self.lib0, self.lib1 = lib0, lib1
        self.dist, self.n = dist, n
        self.static = False
        self.band = None


def _build_segments_for_file(qframes, lib_frames, fid):
    """在一个库文件内找片段。返回 (segments, raw_matches)。"""
    lib_ok = [(t, h, m) for (t, h, m, blank) in lib_frames if not blank]
    buckets = defaultdict(list)   # offset_bucket -> [(qidx, t_lib, dist)]
    raw = defaultdict(list)       # qidx -> [t_lib]
    for (qidx, tq, qh, qm, qblank) in qframes:
        if qblank:
            continue
        for (tl, lh, lm) in lib_ok:
            if (qh == 0) != (lh == 0):
                continue  # 纯色帧只与纯色帧比
            d = (qh ^ lh).bit_count()
            if d <= MATCH_MAX_DIST and abs(qm - lm) <= MEAN_DIFF_MAX:
                off = tl - tq
                buckets[round(off / DT)].append((qidx, tl, d))
                raw[qidx].append(tl)

    segs = []
    used = set()
    ordered = sorted(buckets,
                     key=lambda b: -len({q for q, _, _ in buckets[b]}))
    for b in ordered:
        if b in used:
            continue
        center = b * DT
        cluster = []
        for b2, lst in buckets.items():
            if abs(b2 * DT - center) <= DT + 1e-9:
                cluster.extend(lst)
                used.add(b2)
        best = {}  # qidx -> (t_lib, dist) 取该偏移簇内最优
        for (q, tl, d) in cluster:
            if q not in best or d < best[q][1]:
                best[q] = (tl, d)
        qs = sorted(best)
        if not qs:
            continue
        runs, cur = [], [qs[0]]
        for q in qs[1:]:
            if q - cur[-1] <= 2:      # 允许中间缺一个样本
                cur.append(q)
            else:
                runs.append(cur)
                cur = [q]
        runs.append(cur)
        for run in runs:
            if len(run) < MIN_RUN_SAMPLES:
                continue
            offs = [best[q][0] - q * DT for q in run]
            off = statistics.median(offs)
            q0, q1 = run[0] * DT, run[-1] * DT
            dist = sum(best[q][1] for q in run) / len(run)
            segs.append(Seg(fid, q0, q1, q0 + off, q1 + off, dist, len(run)))
    return segs, raw


def _merge_static(segs, raw):
    """同一文件内: 查询区间重叠且库区间相邻的片段并成"静止带"。"""
    out = []
    groups = []
    for s in sorted(segs, key=lambda s: (s.q0, s.lib0)):
        if groups and s.q0 <= groups[-1][-1].q1 + DT:
            groups[-1].append(s)
        else:
            groups.append([s])
    for g in groups:
        g.sort(key=lambda s: s.lib0)
        cur = g[0]
        for nxt in g[1:]:
            if nxt.lib0 <= cur.lib1 + STATIC_GAP:
                cur = Seg(cur.fid, min(cur.q0, nxt.q0), max(cur.q1, nxt.q1),
                          min(cur.lib0, nxt.lib0), max(cur.lib1, nxt.lib1),
                          min(cur.dist, nxt.dist), 0)
            else:
                out.append(cur)
                cur = nxt
        out.append(cur)
    # 静止带判定: 该查询区间命中的库时刻连通范围明显宽于查询区间
    # -> 画面几乎静止, 时间置信度不足
    for s in out:
        q_lo, q_hi = int(round(s.q0 / DT)), int(round(s.q1 / DT))
        tls = sorted({tl for q in range(q_lo, q_hi + 1)
                      for tl in raw.get(q, ())})
        s.n = len([q for q in range(q_lo, q_hi + 1) if raw.get(q)])
        if not tls:
            continue
        lo, hi = s.lib0, s.lib1
        changed = True
        while changed:
            changed = False
            for t in tls:
                if t < lo and lo - t <= STATIC_GAP:
                    lo, changed = t, True
                elif t > hi and t - hi <= STATIC_GAP:
                    hi, changed = t, True
        if (hi - lo) > (s.q1 - s.q0) + 0.5:
            s.static = True
            s.band = (lo, hi + DT)
    return out


def query_video(db, qpath, thumbs_dir=None):
    qframes = []
    for idx, buf in iter_sampled_frames(qpath):
        hbits, mean, blank = hash_frame(buf)
        qframes.append((idx, idx * DT, hbits, mean, blank))
    n_samples = len(qframes)
    duration = n_samples * DT

    files = dict(db.execute("SELECT id, path FROM files").fetchall())
    lib = defaultdict(list)
    for fid, idx, t, hblob, mean, blank in db.execute(
            "SELECT file_id, idx, t, hash, mean, blank FROM frames"):
        lib[fid].append((t, int.from_bytes(hblob, "big"), mean, blank))

    all_segs = []
    for fid, frames in lib.items():
        segs, raw = _build_segments_for_file(qframes, frames, fid)
        all_segs.extend(_merge_static(segs, raw))

    # 跨文件按查询区间重叠分组 -> 同组成员即同一查询区间的多个候选;
    # 查询时间上相邻但不重叠的段属于不同片段(拼接边界)
    groups = []
    for s in sorted(all_segs, key=lambda s: (s.q0, s.fid)):
        if groups and s.q0 < groups[-1]["q1"] - 1e-9:
            groups[-1]["cands"].append(s)
            groups[-1]["q0"] = min(groups[-1]["q0"], s.q0)
            groups[-1]["q1"] = max(groups[-1]["q1"], s.q1)
        else:
            groups.append({"q0": s.q0, "q1": s.q1, "cands": [s]})

    # 同组候选按相对质量过滤: 明显差于最优候选的视为噪声
    for g in groups:
        if len(g["cands"]) > 1:
            best = min(c.dist for c in g["cands"])
            g["cands"] = [c for c in g["cands"] if c.dist <= best + 6]

    # 无法判断区间
    gaps = []
    pos = 0.0
    for g in groups:
        if g["q0"] > pos + 1e-9:
            gaps.append((pos, g["q0"]))
        pos = max(pos, g["q1"])
    if duration > pos + 1e-9:
        gaps.append((pos, duration))

    # 缩略图
    thumbs = []
    if thumbs_dir:
        os.makedirs(thumbs_dir, exist_ok=True)
        for gi, g in enumerate(groups, 1):
            tq = (g["q0"] + g["q1"]) / 2
            qjpg = os.path.join(thumbs_dir, f"seg{gi}_query_{tq:.1f}s.jpg")
            extract_frame_jpg(qpath, tq, qjpg)
            for ci, s in enumerate(g["cands"], 1):
                tl = max(0.0, s.lib0 + (tq - s.q0))
                ljpg = os.path.join(
                    thumbs_dir,
                    f"seg{gi}_cand{ci}_"
                    f"{os.path.splitext(os.path.basename(files[s.fid]))[0]}"
                    f"_{tl:.1f}s.jpg")
                extract_frame_jpg(files[s.fid], tl, ljpg)
                thumbs.append((qjpg, ljpg))

    return {
        "query": qpath, "duration": duration, "n_samples": n_samples,
        "groups": groups, "gaps": gaps, "files": files,
        "matched": bool(groups),
    }


def fmt_t(t):
    return f"{t:6.1f}s"


def print_report(res):
    print(f"查询: {res['query']}")
    print(f"时长 {res['duration']:.1f}s, 采样 {res['n_samples']} 帧 "
          f"(@{SAMPLE_FPS}fps); 起止时间误差 ≤ ±{BOUND_TOL:.1f}s "
          f"(采样间隔 {DT:.1f}s)")
    if not res["matched"]:
        print("结果: 未匹配 —— 整段查询未在库中找到来源。")
        return
    files = res["files"]
    for gi, g in enumerate(res["groups"], 1):
        n = len(g["cands"])
        head = f"片段 {gi}: 查询 {fmt_t(g['q0'])} – {fmt_t(g['q1'])}"
        if n > 1:
            head += f"  —— 存在 {n} 个候选(镜头在库中重复出现):"
        print(head)
        for ci, s in enumerate(g["cands"], 1):
            tag = f"  候选 {ci}: " if n > 1 else "  -> "
            print(f"{tag}{os.path.basename(files[s.fid])} "
                  f"{fmt_t(s.lib0)} – {fmt_t(s.lib1)}  "
                  f"(命中 {s.n} 样本, 平均哈希距离 {s.dist:.0f}/{HASH_BITS})")
            if s.static and s.band:
                print(f"       !! 画面几乎静止, 时间置信度不足; "
                      f"实际可能范围 {fmt_t(s.band[0])} – {fmt_t(s.band[1])}")
    for (g0, g1) in res["gaps"]:
        print(f"无法判断: 查询 {fmt_t(g0)} – {fmt_t(g1)} "
              f"(库中无对应画面)")


# ---------------- 样本生成 ----------------
def _run(cmd):
    print("+", " ".join(cmd))
    subprocess.run(cmd, check=True)


def _scene_chain(lavfi_inputs, fc_parts, bg, boxes, duration=None):
    """向共享输入列表追加一个动态色块场景(overlay 的 x/y 按帧求值),
    返回该场景在 filter_complex 中的输出标签。"""
    d = f":duration={duration}" if duration else ""
    base = len(lavfi_inputs)
    lavfi_inputs.append(f"color=c={bg}:size=640x360:rate=25{d}")
    cur = f"[{base}:v]"
    for (size, c, x, y) in boxes:
        lavfi_inputs.append(f"color=c={c}:size={size}:rate=25{d}")
        out = f"[s{len(fc_parts)}]"
        fc_parts.append(f"{cur}[{len(lavfi_inputs)-1}:v]"
                        f"overlay=x='{x}':y='{y}'{out}")
        cur = out
    fmt = f"[f{len(fc_parts)}]"
    fc_parts.append(f"{cur}format=yuv420p{fmt}")
    return fmt


def _scene_cmd(bg, boxes, out, enc, seconds):
    inputs, fc = [], []
    v = _scene_chain(inputs, fc, bg, boxes)
    cmd = [FFMPEG, "-y", "-v", "error"]
    for li in inputs:
        cmd += ["-f", "lavfi", "-i", li]
    cmd += ["-filter_complex", ";".join(fc), "-map", v,
            "-t", str(seconds), *enc, "-crf", "20", out]
    _run(cmd)


# 三个库源各自的画面(互不相同的色块运动; 色块始终在画面内)
_BOXES_A = [("100x100", "white", "mod(t*110,540)", "mod(t*60,260)"),
            ("60x140", "0x909090", "mod(t*45,580)", "mod(t*70,220)"),
            ("160x50", "black", "mod(t*90,480)", "280"),
            ("80x80", "0xD0D0D0", "mod(t*35,560)", "mod(t*120,280)"),
            ("40x120", "0x606060", "300", "mod(t*160,240)")]
_BOXES_B = [("80x80", "0xC0C0C0", "mod(t*60,560)", "mod(t*130,280)"),
            ("200x60", "0x101010", "mod(t*40,440)", "150"),
            ("50x50", "white", "580", "mod(t*100,310)"),
            ("120x90", "black", "mod(t*170,520)", "240"),
            ("70x70", "0x808080", "mod(t*95,570)", "10")]
# srcC 的重复镜头(独立于 A/B 的画面)
_BOXES_C1 = [("120x90", "0xE0E0E0", "mod(t*150,520)", "mod(t*50,270)"),
             ("70x70", "black", "400", "mod(t*120,290)"),
             ("90x60", "0xA0A0A0", "mod(t*70,550)", "280")]
_BOXES_C2 = [("90x120", "0xB0B0B0", "mod(t*80,550)", "200"),
             ("140x40", "0x080808", "mod(t*140,500)", "60"),
             ("60x60", "white", "550", "mod(t*90,300)")]


def make_samples(outdir):
    src = os.path.join(outdir, "sources")
    qry = os.path.join(outdir, "queries")
    os.makedirs(src, exist_ok=True)
    os.makedirs(qry, exist_ok=True)
    A = os.path.join(src, "srcA.mp4")
    B = os.path.join(src, "srcB.mp4")
    C = os.path.join(src, "srcC.mp4")
    enc = ["-pix_fmt", "yuv420p", "-c:v", "libx264"]

    # 库源 A/B: 24s 动态色块场景(内容互不相同)
    _scene_cmd("0x282828", _BOXES_A, A, enc, 24)
    _scene_cmd("0x404040", _BOXES_B, B, enc, 24)
    # 库源 C: 6s 镜头X + 6s 镜头Y + 5s 几乎静止(纯色) + 6s 镜头X(重复镜头)
    inputs, fc = [], []
    s1 = _scene_chain(inputs, fc, "0x203040", _BOXES_C1, duration=6)
    s2 = _scene_chain(inputs, fc, "0x402030", _BOXES_C2, duration=6)
    inputs.append("color=c=0x224466:size=640x360:rate=25:duration=5")
    fc.append(f"[{len(inputs)-1}:v]format=yuv420p[solid]")
    s4 = _scene_chain(inputs, fc, "0x203040", _BOXES_C1, duration=6)
    fc.append(f"{s1}{s2}[solid]{s4}concat=n=4:v=1[v]")
    cmd = [FFMPEG, "-y", "-v", "error"]
    for li in inputs:
        cmd += ["-f", "lavfi", "-i", li]
    cmd += ["-filter_complex", ";".join(fc), "-map", "[v]", *enc, "-crf", "20", C]
    _run(cmd)

    # q1: srcA 4.2-10.2s, 轻微裁边 + 改分辨率 + 固定黑边 + 重压
    _run([FFMPEG, "-y", "-v", "error", "-ss", "4.2", "-t", "6", "-i", A,
          "-vf", "crop=624:344:8:8,scale=512:288,pad=512:320:0:16:black",
          *enc, "-crf", "30", os.path.join(qry, "q1_letterbox.mp4")])
    # q2: srcA 2.1-6.1s 拼 srcB 10.3-14.3s
    _run([FFMPEG, "-y", "-v", "error",
          "-ss", "2.1", "-t", "4", "-i", A,
          "-ss", "10.3", "-t", "4", "-i", B,
          "-filter_complex",
          "[0:v]scale=480:270,setsar=1[a];[1:v]scale=480:270,setsar=1[b];"
          "[a][b]concat=n=2:v=1[v]", "-map", "[v]",
          *enc, "-crf", "30", os.path.join(qry, "q2_splice.mp4")])
    # q3: srcC 1.0-5.0s —— 该镜头在 srcC 中出现两次(0-6s 与 17-23s)
    _run([FFMPEG, "-y", "-v", "error", "-ss", "1.0", "-t", "4", "-i", C,
          "-vf", "scale=512:288", *enc, "-crf", "30",
          os.path.join(qry, "q3_repeat.mp4")])
    # q4: srcC 12.5-16.5s —— 几乎静止段
    _run([FFMPEG, "-y", "-v", "error", "-ss", "12.5", "-t", "4", "-i", C,
          *enc, "-crf", "30", os.path.join(qry, "q4_static.mp4")])
    # q5: 与库无关的内容
    _run([FFMPEG, "-y", "-v", "error", "-f", "lavfi", "-i",
          "cellauto=size=480x270:rate=25", "-t", "6", *enc, "-crf", "30",
          os.path.join(qry, "q5_unrelated.mp4")])
    # q6: srcA 14-18s + 3s 无关内容 + srcB 2-6s (中间一段无法判断)
    _run([FFMPEG, "-y", "-v", "error",
          "-ss", "14", "-t", "4", "-i", A,
          "-f", "lavfi", "-t", "3", "-i", "cellauto=size=480x270:rate=25",
          "-ss", "2", "-t", "4", "-i", B,
          "-filter_complex",
          "[0:v]scale=480:270,setsar=1,format=yuv420p[a];"
          "[1:v]setsar=1,format=yuv420p[u];"
          "[2:v]scale=480:270,setsar=1,format=yuv420p[b];"
          "[a][u][b]concat=n=3:v=1[v]",
          "-map", "[v]", *enc, "-crf", "30",
          os.path.join(qry, "q6_midgap.mp4")])

    print("\n样本已生成。基准真值:")
    print("  q1_letterbox : srcA 4.2-10.2s (裁边/缩放/黑边/重压)")
    print("  q2_splice    : srcA 2.1-6.1s  -> srcB 10.3-14.3s")
    print("  q3_repeat    : srcC 1.0-5.0s (该镜头在 srcC 0-6s 与 17-23s 重复)")
    print("  q4_static    : srcC 12.5-16.5s (几乎静止, 时间置信度不足)")
    print("  q5_unrelated : 与库无关, 应未匹配")
    print("  q6_midgap    : srcA 14-18s -> 无关 3s -> srcB 2-6s")
    return A, B, C


# ---------------- 自检测试 ----------------
def selftest(workdir):
    os.makedirs(workdir, exist_ok=True)
    A, B, C = make_samples(workdir)
    db = open_db(os.path.join(workdir, "index.db"))
    index_add(db, [A, B, C])
    qdir = os.path.join(workdir, "queries")
    fails = []

    def check(name, cond, detail=""):
        print(f"  [{'PASS' if cond else 'FAIL'}] {name} {detail}")
        if not cond:
            fails.append(name)

    def run(qname):
        res = query_video(db, os.path.join(qdir, qname),
                          thumbs_dir=os.path.join(workdir, "thumbs", qname))
        print_report(res)
        return res

    def seg_files(res):
        return [os.path.basename(res["files"][s.fid])
                for g in res["groups"] for s in g["cands"]]

    print("\n== q1 黑边/重压 ==")
    r = run("q1_letterbox.mp4")
    ok = (len(r["groups"]) == 1 and len(r["groups"][0]["cands"]) == 1
          and seg_files(r) == ["srcA.mp4"])
    s = r["groups"][0]["cands"][0] if r["groups"] else None
    check("q1 唯一候选 srcA", ok)
    if s:
        check("q1 起点精度", abs(s.lib0 - 4.2) <= BOUND_TOL,
              f"got {s.lib0:.1f} expect 4.2±{BOUND_TOL}")
        check("q1 终点精度", abs(s.lib1 - 10.2) <= BOUND_TOL,
              f"got {s.lib1:.1f} expect 10.2±{BOUND_TOL}")

    print("\n== q2 拼接(顺序可分辨) ==")
    r = run("q2_splice.mp4")
    files = [os.path.basename(r["files"][g["cands"][0].fid])
             for g in r["groups"]]
    check("q2 两段来源顺序 srcA->srcB", files == ["srcA.mp4", "srcB.mp4"],
          f"got {files}")
    if len(r["groups"]) == 2:
        s1, s2 = r["groups"][0]["cands"][0], r["groups"][1]["cands"][0]
        check("q2 srcA 起点", abs(s1.lib0 - 2.1) <= BOUND_TOL,
              f"got {s1.lib0:.1f}")
        check("q2 srcB 起点", abs(s2.lib0 - 10.3) <= BOUND_TOL,
              f"got {s2.lib0:.1f}")

    print("\n== q3 重复镜头多候选 ==")
    r = run("q3_repeat.mp4")
    cands = r["groups"][0]["cands"] if r["groups"] else []
    starts = sorted(c.lib0 for c in cands)
    check("q3 报出 2 个候选", len(cands) == 2, f"got {len(cands)}")
    if len(cands) == 2:
        check("q3 候选位置", abs(starts[0] - 1.0) <= BOUND_TOL
              and abs(starts[1] - 18.0) <= BOUND_TOL, f"got {starts}")

    print("\n== q4 静止段时间置信度 ==")
    r = run("q4_static.mp4")
    s = r["groups"][0]["cands"][0] if r["groups"] else None
    check("q4 命中 srcC", bool(s) and seg_files(r) == ["srcC.mp4"])
    if s:
        check("q4 标记时间置信度不足", s.static)
        if s.band:
            check("q4 可能范围覆盖真值",
                  s.band[0] <= 13.0 and s.band[1] >= 16.5,
                  f"band={s.band[0]:.1f}-{s.band[1]:.1f}")

    print("\n== q5 无关输入 ==")
    r = run("q5_unrelated.mp4")
    check("q5 未匹配", not r["matched"])

    print("\n== q6 前后两来源 + 中间无法判断 ==")
    r = run("q6_midgap.mp4")
    files = [os.path.basename(r["files"][g["cands"][0].fid])
             for g in r["groups"]]
    check("q6 来源顺序 srcA->srcB", files == ["srcA.mp4", "srcB.mp4"],
          f"got {files}")
    check("q6 中间存在无法判断区间",
          any(g1 - g0 >= 2.0 for (g0, g1) in r["gaps"]),
          f"gaps={r['gaps']}")
    if len(r["groups"]) == 2:
        s1, s2 = r["groups"][0]["cands"][0], r["groups"][1]["cands"][0]
        check("q6 srcA 起点", abs(s1.lib0 - 14.0) <= BOUND_TOL,
              f"got {s1.lib0:.1f}")
        check("q6 srcB 起点", abs(s2.lib0 - 2.0) <= BOUND_TOL,
              f"got {s2.lib0:.1f}")

    print("\n== 文件替换后旧版本匹配失效 ==")
    _run([FFMPEG, "-y", "-v", "error", "-f", "lavfi", "-i",
          "life=size=640x360:rate=25:death_color=0x883322", "-t", "24",
          "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "20", B])
    index_add(db, [B])   # 应检测到指纹变化并重建
    r = query_video(db, os.path.join(qdir, "q2_splice.mp4"))
    files = [os.path.basename(r["files"][g["cands"][0].fid])
             for g in r["groups"]]
    check("替换后 q2 不再匹配 srcB", files == ["srcA.mp4"], f"got {files}")
    check("替换后 q2 尾部成为无法判断区间",
          any(g1 > r["duration"] - 1.0 for (g0, g1) in r["gaps"]),
          f"gaps={r['gaps']}")

    print("\n自检" + ("全部通过" if not fails else f"有失败项: {fails}"))
    return 1 if fails else 0


# ---------------- CLI ----------------
def main(argv=None):
    ap = argparse.ArgumentParser(
        description="本地视频镜头索引与比对工具(ffmpeg + 感知哈希)")
    ap.add_argument("--db", default=DEFAULT_DB, help="索引库路径")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("index", help="索引管理")
    isub = p.add_subparsers(dest="sub", required=True)
    pa = isub.add_parser("add", help="添加/刷新文件(替换后旧匹配自动失效)")
    pa.add_argument("files", nargs="+")
    pa.add_argument("--force", action="store_true", help="强制重建")
    isub.add_parser("list", help="列出已索引文件")
    pr = isub.add_parser("remove", help="移除文件")
    pr.add_argument("files", nargs="+")

    pq = sub.add_parser("query", help="比对查询片")
    pq.add_argument("file")
    pq.add_argument("--thumbs", default=None,
                    help="缩略图输出目录(默认 <查询名>_thumbs/)")
    pq.add_argument("--no-thumbs", action="store_true")

    pm = sub.add_parser("mksamples", help="生成演示库源与查询样本")
    pm.add_argument("dir")

    ps = sub.add_parser("selftest", help="生成样本并自检全部功能")
    ps.add_argument("dir")

    args = ap.parse_args(argv)

    if args.cmd == "mksamples":
        make_samples(args.dir)
        return 0
    if args.cmd == "selftest":
        return selftest(args.dir)

    db = open_db(args.db)
    if args.cmd == "index":
        if args.sub == "add":
            index_add(db, args.files, force=args.force)
        elif args.sub == "list":
            index_list(db)
        elif args.sub == "remove":
            index_remove(db, args.files)
    elif args.cmd == "query":
        thumbs = None
        if not args.no_thumbs:
            thumbs = args.thumbs or (
                os.path.splitext(args.file)[0] + "_thumbs")
        res = query_video(db, os.path.abspath(args.file), thumbs_dir=thumbs)
        print_report(res)
        if thumbs and res["matched"]:
            print(f"缩略图: {thumbs}/")
        return 0 if res["matched"] else 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
