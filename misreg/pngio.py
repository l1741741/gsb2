"""纯标准库 PNG 读写（8-bit、非隔行）。

读取支持灰度/调色板/RGB/RGBA，统一返回 RGB 行；
写出固定为 8-bit RGB、filter 0。
"""
import struct
import zlib

PNG_SIG = b"\x89PNG\r\n\x1a\n"


def read_png(path):
    """返回 (w, h, rows)，rows 为长度为 h 的 bytearray 列表，每行 w*3 字节 RGB。"""
    with open(path, "rb") as f:
        data = f.read()
    if data[:8] != PNG_SIG:
        raise ValueError(f"不是 PNG 文件: {path}")
    pos = 8
    idat = bytearray()
    palette = None
    w = h = bitdepth = ctype = interlace = None
    while pos < len(data):
        (length,) = struct.unpack(">I", data[pos:pos + 4])
        tag = data[pos + 4:pos + 8]
        chunk = data[pos + 8:pos + 8 + length]
        pos += 12 + length
        if tag == b"IHDR":
            w, h, bitdepth, ctype, _comp, _filt, interlace = struct.unpack(">IIBBBBB", chunk)
        elif tag == b"PLTE":
            palette = chunk
        elif tag == b"IDAT":
            idat += chunk
        elif tag == b"IEND":
            break
    if bitdepth != 8:
        raise ValueError(f"仅支持 8-bit PNG（当前 bit depth={bitdepth}）: {path}")
    if interlace != 0:
        raise ValueError(f"暂不支持隔行扫描 PNG: {path}")
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}.get(ctype)
    if channels is None:
        raise ValueError(f"不支持的 PNG 颜色类型 {ctype}: {path}")
    if ctype == 3 and palette is None:
        raise ValueError(f"调色板 PNG 缺少 PLTE: {path}")

    raw = zlib.decompress(bytes(idat))
    stride = w * channels
    rows = []
    prev = bytearray(stride)
    i = 0
    for _y in range(h):
        ftype = raw[i]
        i += 1
        line = bytearray(raw[i:i + stride])
        i += stride
        if ftype == 1:  # Sub
            for x in range(channels, stride):
                line[x] = (line[x] + line[x - channels]) & 0xFF
        elif ftype == 2:  # Up
            for x in range(stride):
                line[x] = (line[x] + prev[x]) & 0xFF
        elif ftype == 3:  # Average
            for x in range(stride):
                a = line[x - channels] if x >= channels else 0
                line[x] = (line[x] + ((a + prev[x]) >> 1)) & 0xFF
        elif ftype == 4:  # Paeth
            for x in range(stride):
                a = line[x - channels] if x >= channels else 0
                b = prev[x]
                c = prev[x - channels] if x >= channels else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[x] = (line[x] + pr) & 0xFF
        elif ftype != 0:
            raise ValueError(f"未知 PNG 滤波类型 {ftype}: {path}")
        rows.append(line)
        prev = line

    # 统一转 RGB
    rgb = []
    for line in rows:
        out = bytearray(w * 3)
        if ctype == 2 or ctype == 6:
            for x in range(w):
                s = x * channels
                out[3 * x:3 * x + 3] = line[s:s + 3]
        elif ctype == 0 or ctype == 4:
            for x in range(w):
                g = line[x * channels]
                out[3 * x] = out[3 * x + 1] = out[3 * x + 2] = g
        else:  # 调色板
            for x in range(w):
                p = line[x] * 3
                out[3 * x:3 * x + 3] = palette[p:p + 3]
        rgb.append(out)
    return w, h, rgb


def write_png(path, w, h, rows):
    """写出 8-bit RGB PNG。rows 为 h 行、每行 w*3 字节。"""
    raw = bytearray()
    for y in range(h):
        raw.append(0)
        raw += bytes(rows[y])
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)

    def chunk(tag, payload):
        return (struct.pack(">I", len(payload)) + tag + payload
                + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF))

    data = (PNG_SIG + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(bytes(raw), 6))
            + chunk(b"IEND", b""))
    with open(path, "wb") as f:
        f.write(data)
