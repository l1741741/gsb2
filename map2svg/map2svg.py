#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
map2svg.py — 把「有限颜色」的 PNG 地图转换成可编辑的 SVG 矢量分区图。

用途：老地图图例上每块颜色是手工填的，重新排版时需要把各色范围提取成
可编辑的矢量区域。本工具离线运行，只依赖 Python 标准库。

特性：
  * 按用户给的颜色表（图例）识别颜色；完全透明的像素视为图外；
    未知颜色在报告中逐像素定位，绝不默默归入已有颜色。
  * 同色块按上下左右（4-邻接）连通；只碰一个角的两块是不同区域；
    区域内的洞、被另一块颜色包围的小岛都能正确表达。
  * 导出每个区域一条 <path> 的 SVG（1 单位 = 1 像素，可直接编辑）。
    相邻区域共用的边界只简化一次，两侧几何完全一致。
  * 可选 Douglas-Peucker 简化（--epsilon）；简化后自动回栅格化校验，
    报告面积变化和逐像素不一致的位置（如 1 像素通道被吃掉、
    原本不相连的区域被接通）。
  * 报告列出区域编号、像素面积、相邻区域、图例颜色、包围盒和质心，
    SVG 路径上带 data-* 属性，可从矢量追回输入位置。

用法：
  python3 map2svg.py sample  --out sample.png --legend legend.json
  python3 map2svg.py convert sample.png --legend legend.json --epsilon 0 \
      --svg out.svg --report report.json --preview preview.svg
"""

import argparse
import base64
import json
import math
import struct
import sys
import zlib

# ---------------------------------------------------------------------------
# PNG 读写（仅标准库；支持非交错的 8/16 位灰度、RGB、RGBA、灰度+Alpha、调色板）
# ---------------------------------------------------------------------------

PNG_SIG = b"\x89PNG\r\n\x1a\n"


def read_png(path):
    """返回 (width, height, rows)，rows[y][x] = (r, g, b, a)，各通道 0-255。"""
    with open(path, "rb") as f:
        data = f.read()
    if data[:8] != PNG_SIG:
        raise ValueError("不是 PNG 文件: %s" % path)
    pos = 8
    width = height = bitdepth = ctype = interlace = None
    plte = None
    trns = None
    idat = bytearray()
    while pos + 8 <= len(data):
        (length,) = struct.unpack(">I", data[pos:pos + 4])
        tag = data[pos + 4:pos + 8]
        chunk = data[pos + 8:pos + 8 + length]
        pos += 12 + length
        if tag == b"IHDR":
            width, height, bitdepth, ctype, _comp, _filt, interlace = \
                struct.unpack(">IIBBBBB", chunk)
        elif tag == b"PLTE":
            plte = [tuple(chunk[i:i + 3]) for i in range(0, len(chunk), 3)]
        elif tag == b"tRNS":
            trns = bytes(chunk)
        elif tag == b"IDAT":
            idat += chunk
        elif tag == b"IEND":
            break
    if width is None:
        raise ValueError("PNG 缺少 IHDR")
    if interlace:
        raise ValueError("暂不支持交错 (Adam7) PNG，请先转存为非交错")
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}.get(ctype)
    if channels is None:
        raise ValueError("不支持的 PNG 颜色类型: %d" % ctype)
    if bitdepth not in (1, 2, 4, 8, 16):
        raise ValueError("不支持的位深: %d" % bitdepth)
    if bitdepth != 8 and not (ctype == 3 and bitdepth in (1, 2, 4)) \
            and not (ctype == 0 and bitdepth in (1, 2, 4, 16)) \
            and not (ctype in (2, 4, 6) and bitdepth == 16):
        raise ValueError("颜色类型 %d 不支持位深 %d" % (ctype, bitdepth))

    bits_per_pixel = channels * bitdepth
    stride = (width * bits_per_pixel + 7) // 8
    filt_bpp = max(1, bits_per_pixel // 8)
    raw = zlib.decompress(bytes(idat))
    if len(raw) < (stride + 1) * height:
        raise ValueError("PNG 数据长度不足")

    # 去滤波
    out = bytearray()
    prev = bytearray(stride)
    p = 0
    for _y in range(height):
        ftype = raw[p]
        p += 1
        line = bytearray(raw[p:p + stride])
        p += stride
        if ftype == 1:
            for i in range(filt_bpp, stride):
                line[i] = (line[i] + line[i - filt_bpp]) & 0xFF
        elif ftype == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif ftype == 3:
            for i in range(stride):
                a = line[i - filt_bpp] if i >= filt_bpp else 0
                line[i] = (line[i] + ((a + prev[i]) >> 1)) & 0xFF
        elif ftype == 4:
            for i in range(stride):
                a = line[i - filt_bpp] if i >= filt_bpp else 0
                b = prev[i]
                c = prev[i - filt_bpp] if i >= filt_bpp else 0
                pp = a + b - c
                pa, pb, pc = abs(pp - a), abs(pp - b), abs(pp - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[i] = (line[i] + pr) & 0xFF
        elif ftype != 0:
            raise ValueError("未知滤波类型 %d" % ftype)
        out += line
        prev = line

    def unpack_bits(line, depth, count):
        """从打包位行里取 count 个 depth 位整数。"""
        vals = []
        mask = (1 << depth) - 1
        per_byte = 8 // depth
        for i in range(count):
            byte = line[i // per_byte]
            shift = 8 - depth * (i % per_byte + 1)
            vals.append((byte >> shift) & mask)
        return vals

    rows = []
    for y in range(height):
        line = out[y * stride:(y + 1) * stride]
        row = []
        if ctype == 3:  # 调色板
            idxs = list(line[:width]) if bitdepth == 8 else \
                unpack_bits(line, bitdepth, width)
            for idx in idxs:
                r, g, b = plte[idx] if idx < len(plte) else (0, 0, 0)
                a = trns[idx] if trns and idx < len(trns) else 255
                row.append((r, g, b, a))
        elif ctype == 6:  # RGBA
            step = 8 if bitdepth == 16 else 4
            for x in range(width):
                o = x * step
                row.append((line[o], line[o + step // 4],
                            line[o + 2 * (step // 4)], line[o + 3 * (step // 4)]))
        elif ctype == 2:  # RGB
            step = 6 if bitdepth == 16 else 3
            tkey = None
            if trns and len(trns) >= 6:
                tkey = struct.unpack(">HHH", trns[:6])
                tkey = tuple(v >> 8 for v in tkey) if bitdepth == 16 else \
                    tuple(v & 0xFF for v in tkey)
            for x in range(width):
                o = x * step
                px = (line[o], line[o + step // 3], line[o + 2 * (step // 3)])
                a = 0 if (tkey and px == tkey) else 255
                row.append((px[0], px[1], px[2], a))
        elif ctype == 0:  # 灰度
            if bitdepth == 8:
                vals = list(line[:width])
            elif bitdepth == 16:
                vals = [line[x * 2] for x in range(width)]
            else:
                scale = 255 // ((1 << bitdepth) - 1)
                vals = [v * scale for v in unpack_bits(line, bitdepth, width)]
            tgray = None
            if trns and len(trns) >= 2:
                (tg,) = struct.unpack(">H", trns[:2])
                tgray = (tg >> 8) if bitdepth == 16 else (tg & 0xFF)
            for g in vals:
                a = 0 if (tgray is not None and g == tgray) else 255
                row.append((g, g, g, a))
        elif ctype == 4:  # 灰度 + Alpha
            step = 4 if bitdepth == 16 else 2
            for x in range(width):
                o = x * step
                g, a = line[o], line[o + step // 2]
                row.append((g, g, g, a))
        rows.append(row)
    return width, height, rows


def write_png(path, width, height, rows):
    """写 8 位 RGBA PNG（rows[y][x] = (r,g,b,a)），用于生成样例输入。"""
    raw = bytearray()
    for y in range(height):
        raw.append(0)
        for x in range(width):
            raw += bytes(rows[y][x])
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)

    def chunk(tag, payload):
        c = struct.pack(">I", len(payload)) + tag + payload
        return c + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)

    data = PNG_SIG + chunk(b"IHDR", ihdr) + \
        chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(data)


# ---------------------------------------------------------------------------
# 图例与区域标号
# ---------------------------------------------------------------------------

def normalize_hex(s):
    s = s.strip().lower()
    if not s.startswith("#"):
        s = "#" + s
    if len(s) == 4:  # #rgb -> #rrggbb
        s = "#" + "".join(c * 2 for c in s[1:])
    if len(s) != 7 or any(c not in "0123456789abcdef" for c in s[1:]):
        raise ValueError("非法颜色值: %r" % s)
    return s


def load_legend(path):
    """接受 {"#rrggbb": "名称", ...}、{"colors": {...}} 或
    [{"color": "#rrggbb", "name": "名称"}, ...] 三种写法。"""
    with open(path, "r", encoding="utf-8") as f:
        obj = json.load(f)
    legend = {}
    if isinstance(obj, dict) and "colors" in obj:
        obj = obj["colors"]
    if isinstance(obj, dict):
        for color, name in obj.items():
            legend[normalize_hex(color)] = str(name)
    elif isinstance(obj, list):
        for item in obj:
            legend[normalize_hex(item["color"])] = str(item.get("name", ""))
    else:
        raise ValueError("无法识别的图例格式")
    if not legend:
        raise ValueError("图例为空")
    return legend


def build_regions(rows, width, height, legend, max_unknown_list=50):
    """按图例给像素归类，再按 4-邻接做连通分量标号。

    返回 (lab, regions, unknown_colors, warnings)：
      lab[y][x] = 区域编号（>=0）或 -1（图外/未知颜色）
    """
    color_grid = [[None] * width for _ in range(height)]
    unknown = {}
    semitransparent = []
    for y in range(height):
        for x in range(width):
            r, g, b, a = rows[y][x]
            if a == 0:
                continue  # 完全透明 = 图外
            if a != 255:
                semitransparent.append((x, y, a))
            hexv = "#%02x%02x%02x" % (r, g, b)
            if hexv in legend:
                color_grid[y][x] = hexv
            else:
                lst = unknown.setdefault(hexv, [])
                lst.append((x, y))

    lab = [[-1] * width for _ in range(height)]
    regions = []
    for y0 in range(height):
        for x0 in range(width):
            c = color_grid[y0][x0]
            if c is None or lab[y0][x0] != -1:
                continue
            rid = len(regions)
            stack = [(x0, y0)]
            lab[y0][x0] = rid
            count = 0
            minx = maxx = x0
            miny = maxy = y0
            sx = sy = 0.0
            while stack:
                px, py = stack.pop()
                count += 1
                sx += px + 0.5
                sy += py + 0.5
                minx = min(minx, px)
                maxx = max(maxx, px)
                miny = min(miny, py)
                maxy = max(maxy, py)
                for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    nx, ny = px + dx, py + dy
                    if 0 <= nx < width and 0 <= ny < height \
                            and lab[ny][nx] == -1 \
                            and color_grid[ny][nx] == c:
                        lab[ny][nx] = rid
                        stack.append((nx, ny))
            regions.append({
                "id": rid,
                "color": c,
                "name": legend[c],
                "pixel_area": count,
                "bbox": [minx, miny, maxx + 1, maxy + 1],
                "centroid": [round(sx / count, 3), round(sy / count, 3)],
            })

    unknown_colors = []
    for hexv in sorted(unknown):
        pts = unknown[hexv]
        unknown_colors.append({
            "color": hexv,
            "count": len(pts),
            "pixels": [list(p) for p in pts[:max_unknown_list]],
            "truncated": len(pts) > max_unknown_list,
        })
    warnings = []
    if semitransparent:
        warnings.append(
            "有 %d 个半透明像素（0<alpha<255），已按不透明处理，"
            "前几个位置: %s" % (len(semitransparent), semitransparent[:10]))
    return lab, regions, unknown_colors, warnings


# ---------------------------------------------------------------------------
# 边界提取：像素裂缝边 -> 链（chain）
# ---------------------------------------------------------------------------
# 边是相邻像素（或像素与图外）之间的单位线段，落在整数网格点上。
# 键: ("h", x, y) 表示 (x,y)-(x+1,y) 水平边；("v", x, y) 表示 (x,y)-(x,y+1)。
# 每条边记录两侧标号；两侧标号沿一条链保持不变（度为 2 的顶点不会改变侧标号），
# 因此链是简化的最小单位：一条链只简化一次，两侧区域共用同一份几何。


def extract_edges(lab, width, height):
    """返回 (edges, vertex_adj)。
    edges: key -> (label_a, label_b)，h 边为 (北, 南)，v 边为 (西, 东)。
    vertex_adj: 顶点 (x,y) -> [edge key, ...]
    """
    edges = {}
    vertex_adj = {}

    def add_edge(key, la, lb, v1, v2):
        edges[key] = (la, lb)
        vertex_adj.setdefault(v1, []).append(key)
        vertex_adj.setdefault(v2, []).append(key)

    for y in range(height):
        for x in range(width):
            a = lab[y][x]
            b = lab[y][x + 1] if x + 1 < width else -1
            if a != b:
                add_edge(("v", x + 1, y), a, b, (x + 1, y), (x + 1, y + 1))
            b = lab[y + 1][x] if y + 1 < height else -1
            if a != b:
                add_edge(("h", x, y + 1), a, b, (x, y + 1), (x + 1, y + 1))
    # 上边缘与左边缘（图外视为透明 -1）
    for x in range(width):
        a = lab[0][x]
        if a != -1:
            add_edge(("h", x, 0), -1, a, (x, 0), (x + 1, 0))
    for y in range(height):
        a = lab[y][0]
        if a != -1:
            add_edge(("v", 0, y), -1, a, (0, y), (0, y + 1))
    return edges, vertex_adj


def edge_vertices(key):
    kind, x, y = key
    if kind == "h":
        return (x, y), (x + 1, y)
    return (x, y), (x, y + 1)


def build_chains(edges, vertex_adj):
    """把单位边连成链。链在「度 != 2」的顶点（交叉点）处断开；
    没有交叉点的闭合边界自成一条闭环链。"""
    visited = set()
    chains = []

    def left_right(key, v_from, v_to):
        la, lb = edges[key]
        kind = key[0]
        if kind == "h":
            # 向东走左手边是北
            return (la, lb) if v_to[0] > v_from[0] else (lb, la)
        # 向南走左手边是东
        return (lb, la) if v_to[1] > v_from[1] else (la, lb)

    def walk(e0, v0):
        pts = [v0]
        e, v = e0, v0
        left = right = None
        while True:
            visited.add(e)
            v1, v2 = edge_vertices(e)
            w = v2 if v1 == v else v1
            if left is None:
                left, right = left_right(e, v, w)
            v = w
            if v == pts[0]:  # 回到起点：闭环
                return {"pts": pts, "closed": True,
                        "left": left, "right": right}
            pts.append(v)
            nxt = vertex_adj[v]
            if len(nxt) != 2:  # 交叉点：开链结束
                return {"pts": pts, "closed": False,
                        "left": left, "right": right}
            e = nxt[0] if nxt[1] == e else nxt[1]

    # 先走交叉点出发的链
    for v, es in vertex_adj.items():
        if len(es) == 2:
            continue
        for e in es:
            if e not in visited:
                chains.append(walk(e, v))
    # 剩下的都是闭环
    for e in edges:
        if e not in visited:
            v1, _v2 = edge_vertices(e)
            chains.append(walk(e, v1))
    return chains


# ---------------------------------------------------------------------------
# 区域轮廓装配：按「区域在左手边」的有向链，交叉口优先左转
# ---------------------------------------------------------------------------

def _left_of(d):
    return (d[1], -d[0])


def _right_of(d):
    return (-d[1], d[0])


def _turn_rank(h_in, h_out):
    """从 h_in 转向 h_out 的偏好：左转 0 < 直行 1 < 右转 2 < 掉头 3。"""
    if h_out == _left_of(h_in):
        return 0
    if h_out == h_in:
        return 1
    if h_out == _right_of(h_in):
        return 2
    return 3


def assemble_loops(chains, n_regions):
    """为每个区域求轮廓环。返回 loops_by_region: rid -> [[(chain_id, fwd)], ...]

    交叉口处「优先左转」的规则保证：只在一个角上相碰的同色两块
    （4-邻接下属于不同区域）各自沿紧贴自己的弧走，不会被缝成一条环。
    """
    def heading(p, q):
        return (q[0] - p[0], q[1] - p[1])

    uses_by_region = [[] for _ in range(n_regions)]
    for cid, ch in enumerate(chains):
        if ch["closed"]:
            for side, fwd in (("left", True), ("right", False)):
                r = ch[side]
                if r >= 0:
                    uses_by_region[r].append(("loop", cid, fwd))
            continue
        pts = ch["pts"]
        for side, fwd in (("left", True), ("right", False)):
            r = ch[side]
            if r < 0:
                continue
            if fwd:
                sv, ev = pts[0], pts[-1]
                sh = heading(pts[0], pts[1])
                eh = heading(pts[-2], pts[-1])
            else:
                sv, ev = pts[-1], pts[0]
                sh = heading(pts[-1], pts[-2])
                eh = heading(pts[1], pts[0])
            uses_by_region[r].append(("open", cid, fwd, sv, ev, sh, eh))

    loops_by_region = []
    for rid in range(n_regions):
        loops = []
        opens = []
        for u in uses_by_region[rid]:
            if u[0] == "loop":
                loops.append([(u[1], u[2])])
            else:
                opens.append(u)
        # 起点顶点 -> 有向用途索引
        start_map = {}
        for i, u in enumerate(opens):
            start_map.setdefault(u[3], []).append(i)
        # 每个用途的后继：到达终点顶点后，在从该点出发的用途中选最左转的
        succ = {}
        for i, u in enumerate(opens):
            cands = start_map.get(u[4], [])
            best = None
            best_rank = 99
            for j in cands:
                # u[6]=到达终点时的朝向, opens[j][5]=候选链的起点朝向
                r = _turn_rank(u[6], opens[j][5])
                if r < best_rank:
                    best_rank = r
                    best = j
            succ[i] = best
        seen = [False] * len(opens)
        for i in range(len(opens)):
            if seen[i]:
                continue
            loop = []
            j = i
            while not seen[j]:
                seen[j] = True
                _tag, cid, fwd = opens[j][0], opens[j][1], opens[j][2]
                loop.append((cid, fwd))
                j = succ[j]
            loops.append(loop)
        loops_by_region.append(loops)
    return loops_by_region


# ---------------------------------------------------------------------------
# 折线简化（Douglas-Peucker，链级一次简化，两侧共用）
# ---------------------------------------------------------------------------

def drop_collinear(pts, closed):
    """精确地去掉共线点（不改变几何）。"""
    pts = list(pts)
    if closed and len(pts) > 1 and pts[0] == pts[-1]:
        pts = pts[:-1]
    while True:
        n = len(pts)
        if n < 3:
            break
        out = []
        removed = False
        for i in range(n):
            b = pts[i]
            a = pts[i - 1] if (closed or i > 0) else None
            c = pts[(i + 1) % n] if (closed or i < n - 1) else None
            if a is not None and c is not None:
                cross = (b[0] - a[0]) * (c[1] - b[1]) - \
                        (b[1] - a[1]) * (c[0] - b[0])
                dot_ab_ac = (b[0] - a[0]) * (c[0] - a[0]) + \
                            (b[1] - a[1]) * (c[1] - a[1])
                len_ac = (c[0] - a[0]) ** 2 + (c[1] - a[1]) ** 2
                # 共线且 b 落在线段 a-c 上（不是 180° 尖刺的尖端）
                if cross == 0 and 0 <= dot_ab_ac <= len_ac:
                    removed = True
                    continue
            out.append(b)
        pts = out
        if not removed:
            break
    if closed:
        pts = pts + [pts[0]]
    return pts


def douglas_peucker(pts, eps):
    n = len(pts)
    if n <= 2 or eps <= 0:
        return list(pts)
    keep = [False] * n
    keep[0] = keep[-1] = True
    stack = [(0, n - 1)]
    while stack:
        i, j = stack.pop()
        ax, ay = pts[i]
        bx, by = pts[j]
        dx, dy = bx - ax, by - ay
        seg_len = math.hypot(dx, dy)
        dmax = -1.0
        kmax = -1
        for k in range(i + 1, j):
            px, py = pts[k]
            if seg_len == 0:
                d = math.hypot(px - ax, py - ay)
            else:
                d = abs((px - ax) * dy - (py - ay) * dx) / seg_len
            if d > dmax:
                dmax, kmax = d, k
        if dmax > eps:
            keep[kmax] = True
            stack.append((i, kmax))
            stack.append((kmax, j))
    return [p for p, k in zip(pts, keep) if k]


def simplify_chains(chains, eps):
    """对每条链做一次简化。eps=0 时只做精确的共线点去除。"""
    simplified = []
    for ch in chains:
        pts = ch["pts"]
        if ch["closed"]:
            core = drop_collinear(pts, closed=True)[:-1]
            if eps > 0 and len(core) >= 4:
                # 闭环没有端点，在最上左 / 最下右两处断开成两段弧分别简化
                n = len(core)
                i0 = min(range(n), key=lambda i: (core[i][1], core[i][0]))
                i1 = max(range(n), key=lambda i: (core[i][1], core[i][0]))
                if i0 != i1:
                    lo, hi = min(i0, i1), max(i0, i1)
                    arc1 = core[lo:hi + 1]
                    arc2 = core[hi:] + core[:lo + 1]
                    s1 = douglas_peucker(arc1, eps)
                    s2 = douglas_peucker(arc2, eps)
                    core = s1[:-1] + s2[:-1]
            simplified.append(core)
        else:
            pts2 = drop_collinear(pts, closed=False)
            simplified.append(douglas_peucker(pts2, eps) if eps > 0 else pts2)
    return simplified


# ---------------------------------------------------------------------------
# SVG 输出
# ---------------------------------------------------------------------------

def chain_points(ch, simplified, fwd):
    pts = simplified
    return pts if fwd else list(reversed(pts))


def loop_points(loop, chains, simplified):
    """把一条环（若干有向链）拼成点列（不重复收尾点）。"""
    pts = []
    for cid, fwd in loop:
        seq = chain_points(chains[cid], simplified[cid], fwd)
        if pts and pts[-1] == seq[0]:
            pts.extend(seq[1:])
        else:
            pts.extend(seq)
    if len(pts) > 1 and pts[0] == pts[-1]:
        pts.pop()
    return pts


def signed_area(pts):
    s = 0
    for i in range(len(pts)):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % len(pts)]
        s += x1 * y2 - x2 * y1
    return s / 2.0


def fmt_num(v):
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    return str(v)


def path_d(pts):
    parts = ["M%s,%s" % (fmt_num(pts[0][0]), fmt_num(pts[0][1]))]
    for x, y in pts[1:]:
        parts.append("L%s,%s" % (fmt_num(x), fmt_num(y)))
    parts.append("Z")
    return "".join(parts)


def xml_escape(s):
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;") \
            .replace('"', "&quot;")


def build_region_paths(regions, loops_by_region, chains, simplified):
    """为每个区域生成 path 的 d、各环点列、矢量面积、洞数。"""
    out = []
    for rid, reg in enumerate(regions):
        loops_pts = [loop_points(lp, chains, simplified)
                     for lp in loops_by_region[rid]]
        loops_pts = [p for p in loops_pts if len(p) >= 3]
        d = "".join(path_d(p) for p in loops_pts)
        areas = [signed_area(p) for p in loops_pts]
        vector_area = abs(sum(areas))
        holes = 0
        if areas:
            main = max(areas, key=abs)
            holes = sum(1 for a in areas
                        if (a > 0) != (main > 0) and a != 0)
        out.append({
            "id": rid,
            "d": d,
            "loops": loops_pts,
            "vector_area": vector_area,
            "holes": holes,
        })
    return out


def write_svg(path, width, height, regions, region_paths):
    by_color = {}
    for reg in regions:
        by_color.setdefault(reg["color"], []).append(reg["id"])
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<svg xmlns="http://www.w3.org/2000/svg" '
        'width="%d" height="%d" viewBox="0 0 %d %d">' % (width, height,
                                                         width, height),
        '<!-- map2svg 导出：1 单位 = 1 像素；每个区域一条 path，'
        'data-* 属性可追回输入位置 -->',
        '<g id="regions" fill-rule="evenodd" stroke="none">',
    ]
    for color in sorted(by_color, key=lambda c: by_color[c][0]):
        name = next(r["name"] for r in regions if r["color"] == color)
        lines.append('<g id="color-%s" data-name="%s" fill="%s">'
                     % (color[1:], xml_escape(name), color))
        for rid in by_color[color]:
            reg = regions[rid]
            rp = region_paths[rid]
            bbox = reg["bbox"]
            cen = reg["centroid"]
            lines.append(
                '<path id="r%d" d="%s" data-region-id="%d" data-color="%s" '
                'data-name="%s" data-pixel-area="%d" '
                'data-bbox="%d,%d,%d,%d" data-centroid="%s,%s"/>'
                % (rid, rp["d"], rid, color, xml_escape(reg["name"]),
                   reg["pixel_area"], bbox[0], bbox[1], bbox[2], bbox[3],
                   fmt_num(cen[0]), fmt_num(cen[1])))
        lines.append("</g>")
    lines.append("</g>")
    lines.append("</svg>")
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")


# ---------------------------------------------------------------------------
# 校验：把矢量结果回栅格化，与输入逐像素对照
# ---------------------------------------------------------------------------

def rasterize_region(loops_pts, width, height):
    """对一组环做 even-odd 填充，返回 inside[y][x] 布尔表（按像素中心采样）。"""
    edges = []
    for pts in loops_pts:
        m = len(pts)
        for i in range(m):
            x1, y1 = pts[i]
            x2, y2 = pts[(i + 1) % m]
            if y1 != y2:
                edges.append((x1, y1, x2, y2))
    inside = [[False] * width for _ in range(height)]
    for y in range(height):
        yc = y + 0.5
        xs = []
        for x1, y1, x2, y2 in edges:
            if (y1 <= yc < y2) or (y2 <= yc < y1):
                xs.append(x1 + (yc - y1) * (x2 - x1) / (y2 - y1))
        xs.sort()
        for i in range(0, len(xs) - 1, 2):
            x0 = int(math.ceil(xs[i] - 0.5))
            x1 = int(math.floor(xs[i + 1] - 0.5))
            for x in range(max(0, x0), min(width - 1, x1) + 1):
                inside[y][x] = True
    return inside


def adjacency_of(grid, width, height):
    """相邻区域对 -> 共用边长度（像素单位）。"""
    adj = {}
    for y in range(height):
        for x in range(width):
            a = grid[y][x]
            if a < 0:
                continue
            for dx, dy in ((1, 0), (0, 1)):
                nx, ny = x + dx, y + dy
                if 0 <= nx < width and 0 <= ny < height:
                    b = grid[ny][nx]
                    if b >= 0 and b != a:
                        key = (min(a, b), max(a, b))
                        adj[key] = adj.get(key, 0) + 1
    return adj


def validate(lab, regions, region_paths, width, height, max_list=100):
    """回栅格化并对比。返回 (validation_dict, recon_grid)。"""
    recon = [[-1] * width for _ in range(height)]
    overlaps = []
    for rid in range(len(regions)):
        inside = rasterize_region(region_paths[rid]["loops"], width, height)
        for y in range(height):
            row_i = inside[y]
            row_r = recon[y]
            for x in range(width):
                if row_i[x]:
                    if row_r[x] != -1:
                        overlaps.append((x, y))
                    row_r[x] = rid

    mismatches = []
    mismatch_count = 0
    for y in range(height):
        for x in range(width):
            if recon[y][x] != lab[y][x]:
                mismatch_count += 1
                if len(mismatches) < max_list:
                    mismatches.append([x, y, lab[y][x], recon[y][x]])

    adj_orig = adjacency_of(lab, width, height)
    adj_recon = adjacency_of(recon, width, height)
    added = sorted([list(k) for k in adj_recon if k not in adj_orig])
    lost = sorted([list(k) for k in adj_orig if k not in adj_recon])

    per_region = []
    for rid, reg in enumerate(regions):
        got = sum(1 for y in range(height) for x in range(width)
                  if recon[y][x] == rid)
        per_region.append({
            "region": rid,
            "pixel_area": reg["pixel_area"],
            "reconstructed_area": got,
            "vector_area": round(region_paths[rid]["vector_area"], 3),
            "area_delta": round(region_paths[rid]["vector_area"]
                                - reg["pixel_area"], 3),
            "pixels_lost": sum(
                1 for y in range(height) for x in range(width)
                if lab[y][x] == rid and recon[y][x] != rid),
        })

    validation = {
        "pixel_exact": mismatch_count == 0,
        "mismatch_count": mismatch_count,
        "mismatches": mismatches,
        "overlap_pixels": overlaps[:max_list],
        "overlap_count": len(overlaps),
        "adjacency_preserved": not added and not lost,
        "adjacency_added": added,
        "adjacency_lost": lost,
        "per_region": per_region,
    }
    return validation, recon


# ---------------------------------------------------------------------------
# 预览：原图 + 矢量叠图 + 不一致像素标记（一个 SVG 里分层）
# ---------------------------------------------------------------------------

def write_preview(path, png_path, width, height, regions, region_paths,
                  validation):
    with open(png_path, "rb") as f:
        b64 = base64.b64encode(f.read()).decode("ascii")
    font = max(1.5, min(width, height) / 12.0)
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<svg xmlns="http://www.w3.org/2000/svg" '
        'xmlns:xlink="http://www.w3.org/1999/xlink" '
        'width="%d" height="%d" viewBox="0 0 %d %d">' % (width, height,
                                                         width, height),
        '<!-- 分层预览：layer-original 原图 / layer-vector 矢量叠图 / '
        'layer-labels 区域编号 / layer-mismatches 校验不一致像素 -->',
        '<g id="layer-original">',
        '<image x="0" y="0" width="%d" height="%d" '
        'style="image-rendering:pixelated" '
        'xlink:href="data:image/png;base64,%s" '
        'href="data:image/png;base64,%s"/>' % (width, height, b64, b64),
        '</g>',
        '<g id="layer-vector" fill-rule="evenodd" stroke="none" '
        'fill-opacity="0.55">',
    ]
    for rid, reg in enumerate(regions):
        lines.append('<path d="%s" fill="%s"/>'
                     % (region_paths[rid]["d"], reg["color"]))
    lines.append('</g>')
    lines.append('<g id="layer-labels" font-family="monospace" '
                 'font-size="%s" text-anchor="middle" '
                 'fill="#000000" stroke="#ffffff" stroke-width="0.15">'
                 % fmt_num(round(font, 2)))
    for reg in regions:
        cx, cy = reg["centroid"]
        lines.append('<text x="%s" y="%s">%d</text>'
                     % (fmt_num(cx), fmt_num(cy), reg["id"]))
    lines.append('</g>')
    mism = validation["mismatches"]
    if mism:
        lines.append('<g id="layer-mismatches" fill="#ff00ff">')
        for x, y, _exp, _got in mism:
            lines.append('<rect x="%d" y="%d" width="1" height="1"/>' % (x, y))
        lines.append('</g>')
    lines.append('</svg>')
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")


# ---------------------------------------------------------------------------
# 报告
# ---------------------------------------------------------------------------

def build_report(input_path, legend, lab, regions, unknown_colors, warnings,
                 epsilon, validation, width, height):
    adj = adjacency_of(lab, width, height)
    neighbors = {}
    for (a, b), n in adj.items():
        neighbors.setdefault(a, []).append((b, n))
        neighbors.setdefault(b, []).append((a, n))
    region_entries = []
    for reg in regions:
        rid = reg["id"]
        nb = sorted(neighbors.get(rid, []))
        region_entries.append({
            "id": rid,
            "color": reg["color"],
            "name": reg["name"],
            "pixel_area": reg["pixel_area"],
            "bbox": reg["bbox"],
            "centroid": reg["centroid"],
            "holes": next(rp["holes"] for rp in validation["_region_paths"]
                          if rp["id"] == rid),
            "adjacent": [{"region": b, "color": regions[b]["color"],
                          "name": regions[b]["name"],
                          "shared_border": n} for b, n in nb],
        })
    return {
        "input": {"path": input_path, "width": width, "height": height},
        "epsilon": epsilon,
        "legend": legend,
        "regions": region_entries,
        "unknown_colors": unknown_colors,
        "warnings": warnings,
        "validation": {k: v for k, v in validation.items()
                       if not k.startswith("_")},
    }


def print_summary(report):
    print("输入: %(path)s (%(width)d x %(height)d)" % report["input"])
    print("简化容差 epsilon = %s" % report["epsilon"])
    print("区域数: %d" % len(report["regions"]))
    for r in report["regions"]:
        nb = ", ".join("#%d(+%d)" % (a["region"], a["shared_border"])
                       for a in r["adjacent"]) or "无"
        print("  区域 #%-3d [%s %s] 面积=%-6d 洞=%d bbox=%s 质心=%s 相邻: %s"
              % (r["id"], r["color"], r["name"], r["pixel_area"], r["holes"],
                 r["bbox"], r["centroid"], nb))
    for u in report["unknown_colors"]:
        print("未知颜色 %s: %d 像素, 位置: %s%s"
              % (u["color"], u["count"], u["pixels"],
                 " ...(截断)" if u["truncated"] else ""))
    for w in report["warnings"]:
        print("警告: " + w)
    v = report["validation"]
    print("校验: 逐像素一致 = %s (不一致 %d 像素), 邻接保持 = %s"
          % (v["pixel_exact"], v["mismatch_count"], v["adjacency_preserved"]))
    if not v["pixel_exact"]:
        print("  不一致像素(区域期望值->实际值): %s" % v["mismatches"][:10])
    if v["adjacency_added"]:
        print("  新增邻接(原本不相连的区域被接通!): %s" % v["adjacency_added"])
    if v["adjacency_lost"]:
        print("  丢失邻接: %s" % v["adjacency_lost"])
    deltas = [(p["region"], p["area_delta"]) for p in v["per_region"]
              if abs(p["area_delta"]) > 1e-9]
    if deltas:
        print("  面积变化: %s" % deltas)


# ---------------------------------------------------------------------------
# 样例输入生成
# ---------------------------------------------------------------------------

SAMPLE_LEGEND = {
    "#4caf50": "草地",
    "#2196f3": "水域",
    "#1b5e20": "森林",
    "#e53935": "城区",
}


def generate_sample(png_path, legend_path, include_unknown=True):
    """生成一份小型测试输入：对角相碰的色块、被包围的小岛（含嵌套的洞）、
    1 像素宽的河道与水渠。"""
    W, H = 32, 20
    GRASS = (0x4C, 0xAF, 0x50, 255)
    WATER = (0x21, 0x96, 0xF3, 255)
    FOREST = (0x1B, 0x5E, 0x20, 255)
    CITY = (0xE5, 0x39, 0x35, 255)
    UNKNOWN = (0xFF, 0x00, 0xFF, 255)

    px = [[GRASS] * W for _ in range(H)]

    def rect(x0, y0, x1, y1, c):
        for y in range(y0, y1 + 1):
            for x in range(x0, x1 + 1):
                px[y][x] = c

    # 1 像素高、横贯整幅图的河道 -> 把草地隔成南北两个区域
    rect(0, 15, W - 1, 15, WATER)
    # 森林主体，中间被 1 像素宽的水渠竖直切开 -> 森林分成左右两个区域
    rect(10, 2, 17, 9, FOREST)
    rect(13, 0, 13, 9, WATER)
    # 1 像素宽的森林半岛，伸到河边
    rect(15, 10, 15, 14, FOREST)
    # 湖（被草地包围），湖中有森林小岛，小岛里又有草地洞（嵌套）
    rect(22, 3, 27, 8, WATER)
    rect(23, 4, 26, 7, FOREST)
    rect(24, 5, 25, 6, GRASS)
    # 两个只在一个角上相碰的城区块 -> 必须保持为两个区域
    rect(3, 3, 4, 4, CITY)
    rect(5, 5, 6, 6, CITY)
    # 不在图例里的颜色，用于演示报告定位
    if include_unknown:
        for x, y in ((29, 17), (30, 17), (30, 18)):
            px[y][x] = UNKNOWN

    write_png(png_path, W, H, px)
    with open(legend_path, "w", encoding="utf-8") as f:
        json.dump(SAMPLE_LEGEND, f, ensure_ascii=False, indent=2)
    print("已生成样例: %s (%dx%d) 与图例 %s" % (png_path, W, H, legend_path))


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------

def cmd_convert(args):
    legend = load_legend(args.legend)
    width, height, rows = read_png(args.input)
    lab, regions, unknown_colors, warnings = build_regions(
        rows, width, height, legend)
    if not regions:
        print("错误: 图中没有任何图例内的颜色", file=sys.stderr)
        return 2

    edges, vertex_adj = extract_edges(lab, width, height)
    chains = build_chains(edges, vertex_adj)
    loops_by_region = assemble_loops(chains, len(regions))
    simplified = simplify_chains(chains, args.epsilon)
    region_paths = build_region_paths(regions, loops_by_region, chains,
                                      simplified)

    write_svg(args.svg, width, height, regions, region_paths)

    validation, _recon = validate(lab, regions, region_paths, width, height)
    validation["_region_paths"] = region_paths  # 仅供报告内部使用
    report = build_report(args.input, legend, lab, regions, unknown_colors,
                          warnings, args.epsilon, validation, width, height)
    with open(args.report, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)

    write_preview(args.preview, args.input, width, height, regions,
                  region_paths, report["validation"])

    print_summary(report)
    print("输出: %s (矢量), %s (报告), %s (叠图预览)"
          % (args.svg, args.report, args.preview))
    return 0 if report["validation"]["pixel_exact"] else 1


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="有限颜色 PNG 地图 -> 可编辑 SVG 矢量分区（离线，纯标准库）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    sp = sub.add_parser("sample", help="生成一份小型测试输入（PNG + 图例）")
    sp.add_argument("--out", default="sample.png", help="输出 PNG 路径")
    sp.add_argument("--legend", default="legend.json", help="输出图例 JSON 路径")
    sp.add_argument("--no-unknown", action="store_true",
                    help="不加入图例外的演示像素")

    cp = sub.add_parser("convert", help="把 PNG 转成 SVG 矢量分区")
    cp.add_argument("input", help="输入 PNG（有限颜色）")
    cp.add_argument("--legend", required=True, help="图例 JSON（颜色表）")
    cp.add_argument("--epsilon", type=float, default=0.0,
                    help="折线简化容差（像素），0 = 禁用简化（逐像素精确）")
    cp.add_argument("--svg", help="输出 SVG 路径（默认 <输入名>.svg）")
    cp.add_argument("--report", help="输出报告 JSON（默认 <输入名>.report.json）")
    cp.add_argument("--preview",
                    help="输出叠图预览 SVG（默认 <输入名>.preview.svg）")

    args = ap.parse_args(argv)
    if args.cmd == "sample":
        generate_sample(args.out, args.legend,
                        include_unknown=not args.no_unknown)
        return 0

    import os
    stem = os.path.splitext(os.path.basename(args.input))[0]
    if not args.svg:
        args.svg = stem + ".svg"
    if not args.report:
        args.report = stem + ".report.json"
    if not args.preview:
        args.preview = stem + ".preview.svg"
    if args.epsilon < 0:
        print("错误: epsilon 不能为负", file=sys.stderr)
        return 2
    return cmd_convert(args)


if __name__ == "__main__":
    sys.exit(main())
