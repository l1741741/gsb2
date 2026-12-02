"""图像小工具：缩放、裁剪、画线/箭头/标记。全部操作 RGB 行列表。"""
import math


def box_downscale(rows, w, h, factor):
    """整数倍盒式平均降采样，返回 (rows2, w2, h2)。factor=1 时原样返回。"""
    if factor <= 1:
        return rows, w, h
    w2, h2 = w // factor, h // factor
    out = []
    inv = 1.0 / (factor * factor)
    for y2 in range(h2):
        line = bytearray(w2 * 3)
        for x2 in range(w2):
            r = g = b = 0
            for dy in range(factor):
                src = rows[y2 * factor + dy]
                base = x2 * factor * 3
                for dx in range(factor):
                    p = base + dx * 3
                    r += src[p]
                    g += src[p + 1]
                    b += src[p + 2]
            line[3 * x2] = int(r * inv)
            line[3 * x2 + 1] = int(g * inv)
            line[3 * x2 + 2] = int(b * inv)
        out.append(line)
    return out, w2, h2


def upscale_nearest(rows, w, h, factor):
    out = []
    for y in range(h):
        line = bytearray(w * factor * 3)
        src = rows[y]
        for x in range(w):
            px = src[3 * x:3 * x + 3]
            for dx in range(factor):
                p = (x * factor + dx) * 3
                line[p:p + 3] = px
        for _ in range(factor):
            out.append(bytearray(line))
    return out, w * factor, h * factor


def crop(rows, w, h, cx, cy, half, pad=(200, 200, 200)):
    """以 (cx,cy) 为中心裁 (2*half+1) 见方，越界用 pad 填充。cx/cy 可为浮点。"""
    size = 2 * half + 1
    out = [bytearray(pad * size) for _ in range(size)]
    x0, y0 = int(round(cx)) - half, int(round(cy)) - half
    for yy in range(size):
        sy = y0 + yy
        if 0 <= sy < h:
            for xx in range(size):
                sx = x0 + xx
                if 0 <= sx < w:
                    out[yy][3 * xx:3 * xx + 3] = rows[sy][3 * sx:3 * sx + 3]
    return out, size, size


def paste(dst, dw, dh, src, sw, sh, x0, y0):
    for y in range(sh):
        dy = y0 + y
        if 0 <= dy < dh:
            for x in range(sw):
                dx = x0 + x
                if 0 <= dx < dw:
                    dst[dy][3 * dx:3 * dx + 3] = src[y][3 * x:3 * x + 3]


def _set_px(rows, w, h, x, y, color):
    if 0 <= x < w and 0 <= y < h:
        rows[y][3 * x:3 * x + 3] = bytes(color)


def draw_disc(rows, w, h, cx, cy, radius, color):
    r2 = radius * radius
    for yy in range(int(cy - radius), int(cy + radius) + 1):
        for xx in range(int(cx - radius), int(cx + radius) + 1):
            if (xx - cx) ** 2 + (yy - cy) ** 2 <= r2:
                _set_px(rows, w, h, xx, yy, color)


def draw_line(rows, w, h, x0, y0, x1, y1, color, thickness=1):
    steps = int(max(abs(x1 - x0), abs(y1 - y0))) + 1
    half = thickness // 2
    for i in range(steps + 1):
        t = i / max(steps, 1)
        x = x0 + (x1 - x0) * t
        y = y0 + (y1 - y0) * t
        if thickness <= 1:
            _set_px(rows, w, h, int(round(x)), int(round(y)), color)
        else:
            draw_disc(rows, w, h, x, y, half, color)


def draw_arrow(rows, w, h, x0, y0, x1, y1, color, halo=(255, 255, 255)):
    """带白色描边的箭头，深色/浅色底上都可见。"""
    draw_line(rows, w, h, x0, y0, x1, y1, halo, thickness=3)
    ang = math.atan2(y1 - y0, x1 - x0)
    head = max(4.0, 0.25 * math.hypot(x1 - x0, y1 - y0))
    for da in (math.radians(150), math.radians(-150)):
        hx = x1 + head * math.cos(ang + da)
        hy = y1 + head * math.sin(ang + da)
        draw_line(rows, w, h, x1, y1, hx, hy, halo, thickness=3)
    draw_line(rows, w, h, x0, y0, x1, y1, color, thickness=1)
    for da in (math.radians(150), math.radians(-150)):
        hx = x1 + head * math.cos(ang + da)
        hy = y1 + head * math.sin(ang + da)
        draw_line(rows, w, h, x1, y1, hx, hy, color, thickness=1)


def draw_cross_marker(rows, w, h, cx, cy, color, size=5, thickness=1):
    draw_line(rows, w, h, cx - size, cy, cx + size, cy, color, thickness)
    draw_line(rows, w, h, cx, cy - size, cx, cy + size, color, thickness)


def draw_circle_outline(rows, w, h, cx, cy, radius, color):
    steps = max(12, int(2 * math.pi * radius))
    for i in range(steps):
        a = 2 * math.pi * i / steps
        _set_px(rows, w, h, int(round(cx + radius * math.cos(a))),
                int(round(cy + radius * math.sin(a))), color)
