"""纯标准库 PNG 读写（8-bit，非隔行）。

读取支持 color type 0/2/3/4/6，统一输出 RGBA8；
写出固定为 RGBA8、filter 0。无第三方依赖。
"""
import struct
import zlib

PNG_SIG = b"\x89PNG\r\n\x1a\n"

_CHANNELS = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}


def read_png(path):
    """返回 (w, h, bytes) — RGBA8 像素，行优先。"""
    with open(path, "rb") as f:
        data = f.read()
    if data[:8] != PNG_SIG:
        raise ValueError("不是 PNG 文件: %s" % path)
    pos = 8
    idat = bytearray()
    plte = None
    trns = None
    w = h = bd = ct = None
    while pos < len(data):
        (ln,) = struct.unpack(">I", data[pos:pos + 4])
        typ = data[pos + 4:pos + 8]
        chunk = data[pos + 8:pos + 8 + ln]
        pos += 12 + ln
        if typ == b"IHDR":
            w, h, bd, ct, _comp, _filt, inter = struct.unpack(">IIBBBBB", chunk)
            if bd != 8:
                raise ValueError("仅支持 8-bit 位深 (bit depth=%d)" % bd)
            if inter != 0:
                raise ValueError("不支持隔行扫描 (interlaced) PNG")
            if ct not in _CHANNELS:
                raise ValueError("不支持的 color type %d" % ct)
        elif typ == b"PLTE":
            plte = chunk
        elif typ == b"tRNS":
            trns = chunk
        elif typ == b"IDAT":
            idat += chunk
        elif typ == b"IEND":
            break
    if w is None:
        raise ValueError("缺少 IHDR")

    raw = zlib.decompress(bytes(idat))
    ch = _CHANNELS[ct]
    stride = w * ch
    out = bytearray(w * h * ch)
    prev = bytearray(stride)
    p = 0
    for y in range(h):
        filt = raw[p]
        p += 1
        line = bytearray(raw[p:p + stride])
        p += stride
        if filt == 1:  # Sub
            for i in range(ch, stride):
                line[i] = (line[i] + line[i - ch]) & 0xFF
        elif filt == 2:  # Up
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif filt == 3:  # Average
            for i in range(stride):
                a = line[i - ch] if i >= ch else 0
                line[i] = (line[i] + ((a + prev[i]) >> 1)) & 0xFF
        elif filt == 4:  # Paeth
            for i in range(stride):
                a = line[i - ch] if i >= ch else 0
                b = prev[i]
                c = prev[i - ch] if i >= ch else 0
                pp = a + b - c
                pa = abs(pp - a)
                pb = abs(pp - b)
                pc = abs(pp - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[i] = (line[i] + pr) & 0xFF
        elif filt != 0:
            raise ValueError("未知 filter %d" % filt)
        out[y * stride:(y + 1) * stride] = line
        prev = line

    # 统一转 RGBA8
    n = w * h
    rgba = bytearray(n * 4)
    if ct == 6:
        rgba = out
    elif ct == 2:
        for i in range(n):
            rgba[4 * i:4 * i + 3] = out[3 * i:3 * i + 3]
            rgba[4 * i + 3] = 255
    elif ct == 0:
        for i in range(n):
            g = out[i]
            rgba[4 * i] = g
            rgba[4 * i + 1] = g
            rgba[4 * i + 2] = g
            rgba[4 * i + 3] = 255
    elif ct == 4:
        for i in range(n):
            g = out[2 * i]
            rgba[4 * i] = g
            rgba[4 * i + 1] = g
            rgba[4 * i + 2] = g
            rgba[4 * i + 3] = out[2 * i + 1]
    elif ct == 3:
        if plte is None:
            raise ValueError("调色板 PNG 缺少 PLTE")
        for i in range(n):
            idx = out[i]
            rgba[4 * i:4 * i + 3] = plte[3 * idx:3 * idx + 3]
            rgba[4 * i + 3] = trns[idx] if (trns and idx < len(trns)) else 255
    return w, h, bytes(rgba)


def write_png(path, w, h, rgba):
    """RGBA8 -> PNG（filter 0）。"""
    stride = w * 4
    raw = bytearray()
    for y in range(h):
        raw.append(0)
        raw += rgba[y * stride:(y + 1) * stride]
    comp = zlib.compress(bytes(raw), 6)

    def chunk(typ, payload):
        return (struct.pack(">I", len(payload)) + typ + payload
                + struct.pack(">I", zlib.crc32(typ + payload) & 0xFFFFFFFF))

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    with open(path, "wb") as f:
        f.write(PNG_SIG + chunk(b"IHDR", ihdr) + chunk(b"IDAT", comp)
                + chunk(b"IEND", b""))
