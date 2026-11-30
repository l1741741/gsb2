"""极简 PNG 读写（仅依赖 Python 标准库）。

读取：非隔行、8/16 位、灰度 / 灰度+Alpha / RGB / RGBA（不支持调色板）。
写出：8 位灰度、16 位灰度、8 位 RGB。
"""
import struct
import sys
import zlib
from array import array

PNG_SIG = b'\x89PNG\r\n\x1a\n'


class PngError(ValueError):
    """PNG 文件无法处理，信息面向用户。"""


def _paeth(a, b, c):
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    return b if pb <= pc else c


def read_png(path):
    """返回 (width, height, bit_depth, color_type, raw_bytes)。

    raw_bytes 为还原滤波后的扫描线数据，不含每行开头的滤波字节。
    """
    with open(path, 'rb') as f:
        data = f.read()
    if data[:8] != PNG_SIG:
        raise PngError('%s: 不是 PNG 文件' % path)
    pos = 8
    ihdr = None
    idat = bytearray()
    while pos + 8 <= len(data):
        (length,) = struct.unpack_from('>I', data, pos)
        ctype = data[pos + 4:pos + 8]
        chunk = data[pos + 8:pos + 8 + length]
        pos += 12 + length
        if ctype == b'IHDR':
            ihdr = struct.unpack('>IIBBBBB', chunk)
        elif ctype == b'IDAT':
            idat += chunk
        elif ctype == b'IEND':
            break
    if ihdr is None:
        raise PngError('%s: 缺少 IHDR 块' % path)
    w, h, bitd, colort, _comp, _filt, interlace = ihdr
    if interlace:
        raise PngError('%s: 不支持隔行扫描（interlaced）PNG' % path)
    if colort == 3:
        raise PngError('%s: 不支持调色板 PNG，请先转换成灰度或 RGB' % path)
    if bitd not in (8, 16):
        raise PngError('%s: 仅支持 8/16 位深度（当前 %d 位）' % (path, bitd))
    channels = {0: 1, 2: 3, 4: 2, 6: 4}[colort]
    bpp = channels * (bitd // 8)
    stride = w * bpp
    try:
        raw = zlib.decompress(bytes(idat))
    except zlib.error as exc:
        raise PngError('%s: 像素数据解压失败（%s）' % (path, exc))
    if len(raw) < (stride + 1) * h:
        raise PngError('%s: 像素数据长度不足，文件可能损坏' % path)
    out = bytearray(h * stride)
    prev = bytearray(stride)
    p = 0
    for y in range(h):
        ftype = raw[p]
        p += 1
        line = bytearray(raw[p:p + stride])
        p += stride
        if ftype == 1:  # Sub
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 0xFF
        elif ftype == 2:  # Up
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif ftype == 3:  # Average
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((a + prev[i]) >> 1)) & 0xFF
        elif ftype == 4:  # Paeth
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                c = prev[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + _paeth(a, prev[i], c)) & 0xFF
        elif ftype != 0:
            raise PngError('%s: 未知滤波类型 %d' % (path, ftype))
        out[y * stride:(y + 1) * stride] = line
        prev = line
    return w, h, bitd, colort, bytes(out)


def _write_png(path, w, h, bitd, colort, scanlines):
    def chunk(tag, payload):
        return (struct.pack('>I', len(payload)) + tag + payload
                + struct.pack('>I', zlib.crc32(tag + payload) & 0xFFFFFFFF))

    ihdr = struct.pack('>IIBBBBB', w, h, bitd, colort, 0, 0, 0)
    with open(path, 'wb') as f:
        f.write(PNG_SIG)
        f.write(chunk(b'IHDR', ihdr))
        f.write(chunk(b'IDAT', zlib.compress(bytes(scanlines), 6)))
        f.write(chunk(b'IEND', b''))


def write_gray16(path, w, h, values):
    """把 0..65535 的整数序列写成 16 位灰度 PNG。"""
    arr = array('H', values)
    if sys.byteorder == 'little':
        arr.byteswap()  # PNG 为大端
    raw = arr.tobytes()
    stride = w * 2
    out = bytearray()
    for y in range(h):
        out.append(0)
        out += raw[y * stride:(y + 1) * stride]
    _write_png(path, w, h, 16, 0, out)


def write_gray8(path, w, h, buf):
    stride = w
    out = bytearray()
    for y in range(h):
        out.append(0)
        out += buf[y * stride:(y + 1) * stride]
    _write_png(path, w, h, 8, 0, out)


def write_rgb8(path, w, h, buf):
    stride = w * 3
    out = bytearray()
    for y in range(h):
        out.append(0)
        out += buf[y * stride:(y + 1) * stride]
    _write_png(path, w, h, 8, 2, out)


def load_visible_rgb(path):
    """读取可见光图，统一转成 8 位 RGB，返回 (w, h, bytearray)。"""
    w, h, bitd, colort, raw = read_png(path)
    rgb = bytearray(w * h * 3)
    if colort == 2 and bitd == 8:
        rgb[:] = raw
    elif colort == 2 and bitd == 16:  # 取每通道高字节
        rgb[:] = raw[0::2]
    elif colort == 6 and bitd == 8:  # 丢 alpha
        rgb[0::3] = raw[0::4]
        rgb[1::3] = raw[1::4]
        rgb[2::3] = raw[2::4]
    elif colort == 6 and bitd == 16:
        rgb[0::3] = raw[0::8]
        rgb[1::3] = raw[2::8]
        rgb[2::3] = raw[4::8]
    elif colort == 0:
        gray = raw if bitd == 8 else raw[0::2]
        rgb[0::3] = gray
        rgb[1::3] = gray
        rgb[2::3] = gray
    elif colort == 4:  # 灰度+alpha，丢 alpha
        gray = raw[0::2] if bitd == 8 else raw[0::4]
        rgb[0::3] = gray
        rgb[1::3] = gray
        rgb[2::3] = gray
    else:
        raise PngError('%s: 不支持的颜色类型 %d' % (path, colort))
    return w, h, rgb


def load_thermal_u16(path):
    """读取 16 位灰度热图，返回 (w, h, array('H'), 警告或 None)。

    原值保留，不做任何拉伸；8 位灰度图会被左移 8 位并给出警告。
    """
    w, h, bitd, colort, raw = read_png(path)
    if colort != 0:
        raise PngError('%s: 热图必须是灰度 PNG（当前颜色类型 %d）' % (path, colort))
    warn = None
    if bitd == 16:
        arr = array('H')
        arr.frombytes(raw)
        if sys.byteorder == 'little':
            arr.byteswap()
    else:
        warn = ('%s: 热图是 8 位而不是 16 位，已按 <<8 放大；'
                '建议提供原始 16 位数据以免损失精度' % path)
        arr = array('H', (v << 8 for v in raw))
    return w, h, arr, warn


def load_mask(path, w, h):
    """读取掩模图（任意灰度/RGB），返回 bytearray（0 或 255）。"""
    mw, mh, bitd, colort, raw = read_png(path)
    if (mw, mh) != (w, h):
        raise PngError('%s: 掩模尺寸 %dx%d 与图像 %dx%d 不一致'
                       % (path, mw, mh, w, h))
    if colort == 0 and bitd == 8:
        gray = raw
    elif colort == 0 and bitd == 16:
        gray = raw[0::2]
    elif colort in (2, 6):
        step = 3 if colort == 2 else 4
        gray = raw[0::step] if bitd == 8 else raw[0::step * 2]
    elif colort == 4:
        gray = raw[0::2] if bitd == 8 else raw[0::4]
    else:
        raise PngError('%s: 不支持的掩模颜色类型 %d' % (path, colort))
    return bytearray(255 if v >= 128 else 0 for v in gray)
