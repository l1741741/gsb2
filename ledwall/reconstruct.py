"""从转包输出还原墙面：读 manifest、重建帧、解析点击地址、写 PNG 校样。"""

import json
import os
import struct
import zlib

from .geometry import PanelGeometry, wall_local_to_native
from .packetize import BPP, FAILED_NAME, FRAMES_DIR, is_complete_output


class OutputError(RuntimeError):
    pass


class WallOutput:
    """一个完整转包输出目录的只读视图。"""

    def __init__(self, out_dir):
        self.dir = out_dir
        fail_path = os.path.join(out_dir, FAILED_NAME)
        if os.path.exists(fail_path):
            with open(fail_path, encoding="utf-8") as f:
                rec = json.load(f)
            raise OutputError(
                f"该输出在第 {rec.get('frame_number')} 帧处构建失败，"
                "残留文件不是完整成品"
            )
        manifest_path = os.path.join(out_dir, "manifest.json")
        if not os.path.isfile(manifest_path):
            raise OutputError("缺少 manifest.json，不是完整成品（可能构建中断）")
        with open(manifest_path, encoding="utf-8") as f:
            self.manifest = json.load(f)
        if not is_complete_output(out_dir):
            raise OutputError("输出目录不完整，拒绝回放")

        m = self.manifest
        self.frame_count = m["frame_count"]
        self.fps = m["fps"]
        self.wall_w = m["wall"]["width"]
        self.wall_h = m["wall"]["height"]
        self.source_w = m["source"]["width"]
        self.source_h = m["source"]["height"]
        self.frame_size = m["frame_byte_length"]

        self.panels = []
        # 墙面坐标 -> 面板定位表（与构建时的正向映射同源，保证边界一致）
        self.wall_cells = {}
        for pspec in m["panels"]:
            geom = PanelGeometry(
                pspec["panel_width"], pspec["panel_height"],
                pspec["rotation"], pspec["first_pixel"], pspec["scan"],
            )
            panel = {"spec": pspec, "geom": geom}
            self.panels.append(panel)
            for ly in range(geom.fh):
                for lx in range(geom.fw):
                    self.wall_cells[(pspec["x"] + lx, pspec["y"] + ly)] = (panel, lx, ly)

        self._frame_cache = {}
        self._chain_index = {c["id"]: c for c in m["chains"]}

    def frame_path(self, frame_index):
        if not (0 <= frame_index < self.frame_count):
            raise OutputError(
                f"帧号 {frame_index} 越界，成品共 {self.frame_count} 帧 (0..{self.frame_count - 1})"
            )
        return os.path.join(
            self.dir, FRAMES_DIR, "frame_{:06d}.rgb".format(frame_index)
        )

    def read_frame_bytes(self, frame_index):
        path = self.frame_path(frame_index)
        if not os.path.isfile(path):
            raise OutputError(f"缺少帧文件：{path}")
        with open(path, "rb") as f:
            data = f.read()
        if len(data) != self.frame_size:
            raise OutputError(
                f"{path} 字节数 {len(data)} 与 manifest 声明 {self.frame_size} 不符"
            )
        return data

    def reconstruct_wall(self, frame_index):
        """按接收卡字节顺序还原整面墙，返回 rgb24 字节（未铺板处为黑色）。

        重建时先按链的 color_order 把字节解释回 RGB，再贴回墙面坐标。
        """
        if frame_index in self._frame_cache:
            return self._frame_cache[frame_index]
        data = self.read_frame_bytes(frame_index)
        wall = bytearray(self.wall_w * self.wall_h * BPP)
        m = self.manifest

        chain_by_id = {c["id"]: c for c in m["chains"]}
        spans_by_panel = {}
        for recv in m["receivers"]:
            for span in recv["panel_order"]:
                spans_by_panel[span["panel_id"]] = span
        for pspec in m["panels"]:
            chain = chain_by_id[pspec["chain"]]
            grb = chain["color_order"] == "GRB"
            chain_off = chain["frame_byte_offset"]
            span = spans_by_panel[pspec["id"]]
            base = chain_off + span["byte_offset_in_chain"]
            geom = PanelGeometry(
                pspec["panel_width"], pspec["panel_height"],
                pspec["rotation"], pspec["first_pixel"], pspec["scan"],
            )
            for k, lx, ly, u, v in geom.pixel_order():
                p = base + k * BPP
                c0, c1, c2 = data[p], data[p + 1], data[p + 2]
                r, g, b = (c1, c0, c2) if grb else (c0, c1, c2)
                wx, wy = pspec["x"] + lx, pspec["y"] + ly
                wo = (wy * self.wall_w + wx) * BPP
                wall[wo] = r
                wall[wo + 1] = g
                wall[wo + 2] = b

        if len(self._frame_cache) < 8:
            self._frame_cache[frame_index] = bytes(wall)
        return bytes(wall)

    def resolve_click(self, frame_index, wall_x, wall_y):
        """墙面上的点击 -> 板内地址与源图坐标（以及字节位置）。"""
        if not (0 <= wall_x < self.wall_w and 0 <= wall_y < self.wall_h):
            raise OutputError(f"点击坐标 ({wall_x},{wall_y}) 越出墙面")
        cell = self.wall_cells.get((wall_x, wall_y))
        if cell is None:
            return {
                "frame_index": frame_index,
                "wall_x": wall_x,
                "wall_y": wall_y,
                "covered": False,
                "note": "该墙面像素未铺板",
            }
        panel, lx, ly = cell
        pspec, geom = panel["spec"], panel["geom"]
        u, v = wall_local_to_native(lx, ly, geom.pw, geom.ph, geom.rotation)
        k = geom.index_at_wall_local(lx, ly)

        chain = self._chain_index[pspec["chain"]]
        receiver = next(r for r in self.manifest["receivers"]
                        if r["name"] == chain["receiver"])
        span = next(s for s in receiver["panel_order"]
                    if s["panel_id"] == pspec["id"])
        intra_chain_byte = span["byte_offset_in_chain"] + k * BPP
        frame_byte = span["frame_byte_offset"] + k * BPP

        data = self.read_frame_bytes(frame_index)
        c0, c1, c2 = data[frame_byte], data[frame_byte + 1], data[frame_byte + 2]
        grb = chain["color_order"] == "GRB"
        rgb = (c1, c0, c2) if grb else (c0, c1, c2)

        return {
            "frame_index": frame_index,
            "covered": True,
            "wall_x": wall_x,
            "wall_y": wall_y,
            "panel_id": pspec["id"],
            "rotation": pspec["rotation"],
            "scan": pspec["scan"],
            "first_pixel": pspec["first_pixel"],
            "native_u": u,
            "native_v": v,
            "intra_panel_pixel_index": k,
            "intra_panel_byte_offset": k * BPP,
            "chain": pspec["chain"],
            "receiver": pspec["receiver"],
            "chain_position": pspec["chain_position"],
            "intra_chain_byte_offset": intra_chain_byte,
            "frame_byte_offset": frame_byte,
            "source_x": pspec["source"]["x"] + u,
            "source_y": pspec["source"]["y"] + v,
            "stored_triplet": [c0, c1, c2],
            "color_order": chain["color_order"],
            "rgb_after_reconstruction": list(rgb),
            "brightness_max": chain["brightness_max"],
        }


def write_png(path, rgb24, width, height, panel_rects=None):
    """纯标准库写 8-bit RGB PNG。

    panel_rects: 可选 [(x, y, w, h), ...]，把板边缘描成暗红色网格（校样用）。
    """
    if len(rgb24) != width * height * BPP:
        raise OutputError("PNG 输入字节数与尺寸不符")
    buf = bytearray(rgb24)
    if panel_rects:
        rcol, gcol, bcol = 120, 20, 20
        edges = set()
        for x, y, w, h in panel_rects:
            for xx in range(x, x + w):
                edges.add((xx, y))
                edges.add((xx, y + h - 1))
            for yy in range(y, y + h):
                edges.add((x, yy))
                edges.add((x + w - 1, yy))
        for x, y in edges:
            if 0 <= x < width and 0 <= y < height:
                o = (y * width + x) * BPP
                buf[o] = (buf[o] + rcol) // 2
                buf[o + 1] = (buf[o + 1] + gcol) // 2
                buf[o + 2] = (buf[o + 2] + bcol) // 2

    raw = bytearray()
    stride = width * BPP
    for y in range(height):
        raw.append(0)  # filter type 0
        raw.extend(buf[y * stride:(y + 1) * stride])
    compressed = zlib.compress(bytes(raw), 9)

    def chunk(tag, payload):
        out = struct.pack(">I", len(payload)) + tag + payload
        crc = zlib.crc32(tag + payload) & 0xFFFFFFFF
        return out + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", ihdr)
    png += chunk(b"IDAT", compressed)
    png += chunk(b"IEND", b"")
    if path is not None:
        with open(path, "wb") as f:
            f.write(png)
    return png
