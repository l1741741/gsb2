"""板卡几何映射。

一块板有三套坐标：

1. 板内原生坐标 (u, v)：u 沿板的原生长边 0..pw-1，v 沿原生短边 0..ph-1，
   与源画面裁剪区一一对应。
2. 墙面足迹坐标 (lx, ly)：板上墙后（含 90 度倍数旋转）在墙面上占据的矩形，
   lx/ly 是相对足迹左上角的坐标。
3. 链上字节序号 k：接收卡实际收到的像素序号，由首像素位置和扫描方式决定。

本模块只做纯函数几何计算，转包（packetize）和回放（preview/proof）共用同一套
正反映射，保证“预览看到的边界坐标”和“字节里的地址”必然一致。
"""

ROTATIONS = (0, 90, 180, 270)
FIRST_PIXELS = ("top-left", "top-right", "bottom-left", "bottom-right")
SCANS = ("raster", "serpentine")


class GeometryError(ValueError):
    """几何参数非法。"""


def normalize_rotation(rotation):
    """把任意整数旋转归一到 0/90/180/270（顺时针角度）。"""
    if not isinstance(rotation, int) or isinstance(rotation, bool):
        raise GeometryError(f"rotation 必须是整数，收到 {rotation!r}")
    r = rotation % 360
    if r % 90 != 0:
        raise GeometryError(f"rotation 必须是 90 的倍数，收到 {rotation}")
    return r


def footprint_size(pw, ph, rotation):
    """返回板上墙后的足迹尺寸 (宽度, 高度)。"""
    r = normalize_rotation(rotation)
    if r in (0, 180):
        return pw, ph
    return ph, pw


def native_to_wall_local(u, v, pw, ph, rotation):
    """板内原生坐标 -> 墙面足迹内坐标。"""
    r = normalize_rotation(rotation)
    if not (0 <= u < pw and 0 <= v < ph):
        raise GeometryError(f"原生坐标 ({u},{v}) 越界，板尺寸 {pw}x{ph}")
    if r == 0:
        return u, v
    if r == 90:  # 顺时针 90
        return ph - 1 - v, u
    if r == 180:
        return pw - 1 - u, ph - 1 - v
    return v, pw - 1 - u  # 270


def wall_local_to_native(lx, ly, pw, ph, rotation):
    """墙面足迹内坐标 -> 板内原生坐标（native_to_wall_local 的逆函数）。"""
    r = normalize_rotation(rotation)
    fw, fh = footprint_size(pw, ph, r)
    if not (0 <= lx < fw and 0 <= ly < fh):
        raise GeometryError(f"足迹坐标 ({lx},{ly}) 越界，足迹尺寸 {fw}x{fh}")
    if r == 0:
        return lx, ly
    if r == 90:
        return ly, ph - 1 - lx
    if r == 180:
        return pw - 1 - lx, ph - 1 - ly
    return pw - 1 - ly, lx  # 270


class PanelGeometry:
    """一块板的完整字节排布几何。

    字节序号 k 从 0 开始逐行排列：行沿足迹水平方向前进，首像素位置决定起点角，
    raster 每行同方向，serpentine 奇数行掉头。
    """

    def __init__(self, pw, ph, rotation, first_pixel, scan):
        r = normalize_rotation(rotation)
        if first_pixel not in FIRST_PIXELS:
            raise GeometryError(f"first_pixel 非法：{first_pixel!r}")
        if scan not in SCANS:
            raise GeometryError(f"scan 非法：{scan!r}")
        self.pw = pw
        self.ph = ph
        self.rotation = r
        self.first_pixel = first_pixel
        self.scan = scan
        self.fw, self.fh = footprint_size(pw, ph, r)
        self.pixel_count = self.fw * self.fh

        top = first_pixel.startswith("top")
        left = first_pixel.endswith("left")
        self.start_row = 0 if top else self.fh - 1
        self.start_col = 0 if left else self.fw - 1
        self.row_step = 1 if top else -1
        self.base_col_step = 1 if left else -1

    def _col_step(self, relative_row):
        step = self.base_col_step
        if self.scan == "serpentine" and relative_row % 2 == 1:
            step = -step
        return step

    def pixel_order(self):
        """按字节序号 k 产出 (k, 足迹lx, 足迹ly, 原生u, 原生v)。"""
        for j in range(self.fh):
            ly = self.start_row + j * self.row_step
            col_step = self._col_step(j)
            for c in range(self.fw):
                lx = c if col_step == 1 else self.fw - 1 - c
                k = j * self.fw + c
                u, v = wall_local_to_native(lx, ly, self.pw, self.ph, self.rotation)
                yield k, lx, ly, u, v

    def index_at_wall_local(self, lx, ly):
        """足迹内坐标 -> 字节序号 k（pixel_order 的逆，用于点击查地址）。"""
        if not (0 <= lx < self.fw and 0 <= ly < self.fh):
            raise GeometryError(f"足迹坐标 ({lx},{ly}) 越界，足迹尺寸 {self.fw}x{self.fh}")
        j = (ly - self.start_row) * self.row_step
        if not (0 <= j < self.fh):
            raise GeometryError("足迹坐标反推行号失败")
        col_step = self._col_step(j)
        c = lx if col_step == 1 else self.fw - 1 - lx
        return j * self.fw + c
