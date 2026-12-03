"""按播放结果把局部帧展平到完整画布。

关键不变量
----------
* 所有取帧（顺序遍历、直接定位第 k 帧、CLI 批量导出）都走同一个
  :meth:`Compositor.step` 状态机；``render_at(k)`` 只是把同一过程重放到 k，
  因此「连续读取」与「直接定位」同一帧得到的像素必然逐字节一致。
* 画布始终是完整 ``width x height`` 的 RGBA，初始全透明。
* 每帧先按 blend 合成出「该帧显示期间观众看到的画面」并输出，**然后**才按该帧的
  disposal 推进到下一帧的起始画布：
  - LEAVE(0/1)：结果留驻；
  - BACKGROUND(2)：把本帧矩形恢复为透明黑（GIF 无透明信息的全不透明文件例外，
    由解码层/策略决定——本工具统一输出透明 PNG，故背景恢复即清为透明；
    GIF 背景色索引信息保留在 Source.background_index 供追溯）；
  - PREVIOUS(3)：把本帧矩形恢复为合成该帧之前的画布内容。
"""

from __future__ import annotations

from .model import Blend, Disposal, RawFrame, Source


class Compositor:
    """单遍顺序合成器。``step`` 一次推进一帧并返回该帧的完整画布副本。"""

    def __init__(self, source: Source):
        self.source = source
        self.width = source.width
        self.height = source.height
        self.canvas = bytearray(self.width * self.height * 4)

    # -- 基础像素操作 -------------------------------------------------------

    def _paste_source(self, frame: RawFrame) -> None:
        """Blend.SOURCE：帧矩形整体替换（含 alpha）。"""
        cw = self.width
        fx, fy, fw, fh = frame.x, frame.y, frame.w, frame.h
        src = frame.rgba
        for row in range(fh):
            dst_off = ((fy + row) * cw + fx) * 4
            src_off = row * fw * 4
            self.canvas[dst_off : dst_off + fw * 4] = src[src_off : src_off + fw * 4]

    def _blend_over(self, frame: RawFrame) -> None:
        """标准 source-over（直色 alpha，8-bit 整数运算，四舍五入）。

        用统一的整数推导避免半透明目标下的量纲错误：
        αo = αs + αd(1−αs)，Co·αo = Cs·αs + Cd·αd(1−αs)（alpha 取 0..255 字节），
        令 ``denom = sa*255 + da*(255-sa)``（= 65025·αo），则
        ``out_a ≈ denom/255``，``out_c = (sr*sa*255 + dr*da*(255-sa)) / denom``。
        """
        cw = self.width
        fx, fy, fw, fh = frame.x, frame.y, frame.w, frame.h
        src = frame.rgba
        canvas = self.canvas
        for row in range(fh):
            dst_base = ((fy + row) * cw + fx) * 4
            src_base = row * fw * 4
            for col in range(fw):
                si = src_base + col * 4
                di = dst_base + col * 4
                sr, sg, sb, sa = src[si], src[si + 1], src[si + 2], src[si + 3]
                if sa == 255:
                    canvas[di] = sr
                    canvas[di + 1] = sg
                    canvas[di + 2] = sb
                    canvas[di + 3] = 255
                    continue
                if sa == 0:
                    continue
                dr, dg, db, da = canvas[di], canvas[di + 1], canvas[di + 2], canvas[di + 3]
                inv_sa = 255 - sa
                denom = sa * 255 + da * inv_sa
                if denom == 0:
                    canvas[di : di + 4] = b"\x00\x00\x00\x00"
                    continue
                out_a = (denom + 127) // 255
                out_a = max(0, min(255, out_a))
                canvas[di] = (sr * sa * 255 + dr * da * inv_sa + denom // 2) // denom
                canvas[di + 1] = (sg * sa * 255 + dg * da * inv_sa + denom // 2) // denom
                canvas[di + 2] = (sb * sa * 255 + db * da * inv_sa + denom // 2) // denom
                canvas[di + 3] = out_a

    def _region_bytes(self, frame: RawFrame) -> bytes:
        """截取当前画布上帧矩形的副本。"""
        cw = self.width
        out = bytearray(frame.w * frame.h * 4)
        for row in range(frame.h):
            src_off = ((frame.y + row) * cw + frame.x) * 4
            dst_off = row * frame.w * 4
            out[dst_off : dst_off + frame.w * 4] = self.canvas[
                src_off : src_off + frame.w * 4
            ]
        return bytes(out)

    def _restore_region(self, frame: RawFrame, data: bytes) -> None:
        cw = self.width
        for row in range(frame.h):
            dst_off = ((frame.y + row) * cw + frame.x) * 4
            src_off = row * frame.w * 4
            self.canvas[dst_off : dst_off + frame.w * 4] = data[
                src_off : src_off + frame.w * 4
            ]

    def _clear_region(self, frame: RawFrame) -> None:
        cw = self.width
        fill = frame.background_fill or (0, 0, 0, 0)
        row_bytes = bytes(fill) * frame.w
        for row in range(frame.h):
            dst_off = ((frame.y + row) * cw + frame.x) * 4
            self.canvas[dst_off : dst_off + frame.w * 4] = row_bytes

    # -- 状态机 -------------------------------------------------------------

    def step(self, frame: RawFrame) -> bytes:
        """合成一帧并返回该帧展示画面的完整画布副本（此后按 disposal 推进状态）。"""
        previous_snapshot: bytes | None = None
        if frame.disposal is Disposal.PREVIOUS:
            previous_snapshot = self._region_bytes(frame)

        if frame.blend is Blend.SOURCE:
            self._paste_source(frame)
        else:
            self._blend_over(frame)

        shown = bytes(self.canvas)

        if frame.disposal is Disposal.BACKGROUND:
            self._clear_region(frame)
        elif frame.disposal is Disposal.PREVIOUS and previous_snapshot is not None:
            self._restore_region(frame, previous_snapshot)
        # LEAVE：保留合成结果
        return shown

    def run(self) -> list[bytes]:
        """顺序跑完所有帧，返回每帧的展平画布。"""
        return [self.step(f) for f in self.source.frames]


def render_all(source: Source) -> list[bytes]:
    """顺序展平全部帧。"""
    return Compositor(source).run()


def render_at(source: Source, frame_index: int) -> bytes:
    """直接定位到第 ``frame_index`` 帧（0 起）：从初始画布重放至该帧。

    与 :func:`render_all` 中同一下标的结果来自完全相同的 :class:`Compositor`
    状态机，保证直接定位与连续读取一致。
    """
    if not 0 <= frame_index < len(source.frames):
        raise IndexError(f"帧号 {frame_index} 越界（共 {len(source.frames)} 帧）")
    comp = Compositor(source)
    shown = b""
    for i, frame in enumerate(source.frames):
        shown = comp.step(frame)
        if i == frame_index:
            return shown
    return shown  # pragma: no cover
