"""渲染引擎：立体声输入 × 四条单声道响应 → 立体声输出。

核心约定：
- 每条启用的路由一个 OverlapAdd 卷积器，FFT 长度由最长响应决定，
  与 I/O 块长 block_size 无关，所以只改 block_size 时浮点处理顺序不变；
- 两个输入可以同时流向同一个输出，在样本索引上直接相加，
  叠加的正负号与时间关系原样保留（卷积是线性的，交换律保证
  “分别渲染再相加”与“引擎内相加”逐样本相等）；
- 内存只持有响应、各卷积器的 overlap（最长响应量级）与一个 I/O 块，
  与素材总长度无关；
- 量化只在写 16-bit WAV 时发生一次，规则统一在 wavio.StereoWriter。
"""

from __future__ import annotations

import os
import time
from dataclasses import dataclass, field

from .config import RenderConfig, RouteSpec
from .errors import ARenderError, ClippingError, ConfigError, WavFormatError
from .fft import OverlapAdd, next_power_of_two
from .wavio import WavReader, StereoWriter, WavInfo

# 量化器真实钳位阈值：round(|v|*32768) >= 32767.5 时会被夹到 int16 边界，
# 即 |v| >= 32766.5/32768（恰好 1.0 也会钳位，因此判超限）
CLIP_LIMIT = 32766.5 / 32768.0
MAX_CLIP_RECORDS = 1000


@dataclass
class RouteReport:
    name: str
    enabled: bool
    input_channel: str
    output_channel: str
    response_path: str | None
    response_frames: int
    delay_samples: int
    gain_linear: float
    effective_ir_length: int
    input_frames_consumed: int
    contribution_peak: float          # 该路由在其输出声道上的独立峰值
    contribution_peak_at: int | None  # 全局样本索引（未截断前）


@dataclass
class ChannelStats:
    float_peak: float = 0.0
    float_peak_at: int | None = None
    clip_count: int = 0
    first_clip_at: int | None = None
    last_clip_at: int | None = None
    clip_positions: list[int] = field(default_factory=list)


@dataclass
class RenderResult:
    output_path: str
    frame_rate: int
    input_frames: int
    output_frames: int
    tail_mode: str
    on_clip: str
    attenuation_factor: float
    channels: dict[str, ChannelStats]
    routes: list[RouteReport]
    output_info: WavInfo
    report_path: str
    elapsed_seconds: float
    shared_fft_size: int = 0


class _Runtime:
    """一条启用路由的运行态。"""

    def __init__(self, spec: RouteSpec, impulse: list[float]):
        self.spec = spec
        self.response_frames = len(impulse)  # 响应文件的原始帧数（报告用）
        padded = [0.0] * spec.delay_samples
        padded.extend(v * spec.gain for v in impulse)
        # 去掉响应尾部的零值以缩短 FFT；delay 前导零必须保留。
        # 裁零不改变卷积结果，只改变记账用的有效长度。
        while len(padded) > 1 and padded[-1] == 0.0:
            padded.pop()
        self.effective_ir = padded
        self.convolver: OverlapAdd | None = None  # 由 Engine 统一注入 N/hop
        self.consumed = 0
        self.peak = 0.0
        self.peak_at: int | None = None

    def account(self, block: list[float], base_index: int) -> None:
        if not block:
            return
        local_peak = max(abs(v) for v in block)
        if local_peak > self.peak:
            self.peak = local_peak
            offset = max(range(len(block)), key=lambda i: abs(block[i]))
            self.peak_at = base_index + offset


class Engine:
    def __init__(self, cfg: RenderConfig):
        self.cfg = cfg
        self.input_info: WavInfo | None = None
        self.runtimes: list[_Runtime] = []
        self.shared_n = 0
        self.hop = 0
        self._load()

    def _load(self) -> None:
        cfg = self.cfg
        with WavReader(cfg.input_path, expected_channels=2, role="输入") as reader:
            self.input_info = reader.info
        rate = self.input_info.frame_rate

        for spec in cfg.routes:
            if not spec.enabled:
                continue
            resp_path = cfg.resolve(spec.response_path)  # type: ignore[arg-type]
            with WavReader(resp_path, expected_channels=1, role="响应") as rr:
                if rr.info.frame_rate != rate:
                    raise ConfigError(
                        f"响应采样率 {rr.info.frame_rate} Hz 与输入采样率 "
                        f"{rate} Hz 不一致（文件 {resp_path}）",
                        route=spec.label,
                    )
                if rr.info.n_frames <= 0:
                    raise ConfigError(
                        f"响应文件 {resp_path} 没有任何采样", route=spec.label
                    )
                # read_all_mono 内部会对残缺数据抛 TruncatedWavError
                impulse = rr.read_all_mono()
            self.runtimes.append(_Runtime(spec, impulse))

        if self.runtimes:
            max_ir = max(len(rt.effective_ir) for rt in self.runtimes)
            self.shared_n = max(2, next_power_of_two(max_ir * 2))
            # 所有卷积器共用同一个 N 与 hop（按最长响应对齐）；
            # 短响应只是 FFT 里多些零，N >= hop+L-1 保证不发生循环混叠。
            self.hop = self.shared_n - max_ir + 1
            for rt in self.runtimes:
                rt.convolver = OverlapAdd(
                    rt.effective_ir,
                    fft_size=self.shared_n,
                    hop=self.hop,
                )
        else:
            self.shared_n = 0
            self.hop = 0

    # ------------------------------------------------------------------
    def process(self, sink: StereoWriter, gain_scale: float = 1.0
                ) -> tuple[dict[str, ChannelStats], int]:
        """跑一遍完整处理并写入 sink，返回声道统计与写出帧数。

        overlap-save 由引擎在固定 N 点块缓冲上完成：
        每块把上一块残留的 (N-hop) 点放在缓冲前段，本块各路由的 N 点
        卷积从索引 0 叠加；前 hop 点确定后写出，后 (N-hop) 点成为新残留。
        """
        cfg = self.cfg
        stats = {label: ChannelStats() for label in ("L", "R")}
        # 同一 Engine 可能跑两遍（attenuate 模式），卷积器本身无状态，
        # 但每路由的记账字段必须在每遍开头归零，避免消耗帧数/峰值翻倍。
        for rt in self.runtimes:
            rt.consumed = 0
            rt.peak = 0.0
            rt.peak_at = None
        pending: list[list[float]] = [[], []]   # 尚未凑成 hop 的输入
        n = self.shared_n
        hop = self.hop
        carry_len = n - hop if self.runtimes else 0
        out_carry = [[0.0] * carry_len for _ in range(2)]
        emitted = 0
        input_total = 0

        # 两种模式的精确目标长度：
        # full = 原片长度 + (最长有效响应 - 1)；original = 原片长度。
        # 没有可播放采样时不凭空写出响应尾巴，两种模式都输出 0 帧。
        n_input = self.input_info.n_frames
        if self.runtimes and n_input > 0:
            max_ir = max(len(rt.effective_ir) for rt in self.runtimes)
            target_total = (n_input + max_ir - 1
                            if cfg.tail_mode == "full"
                            else n_input)
        else:
            target_total = n_input

        def emit(out_blocks: list[list[float]]) -> None:
            """记账并写出；超过目标长度的部分（original 模式）不写盘。

            统计在统一乘 gain_scale 之后进行，因此同一套代码在两遍渲染里
            都描述“真正会被写进 16-bit PCM 的值”。
            """
            nonlocal emitted
            if not out_blocks:
                return
            length = len(out_blocks[0])
            if not all(len(b) == length for b in out_blocks):
                raise RuntimeError("两路输出块长度不一致")
            scaled = [[v * gain_scale for v in b] for b in out_blocks]
            for ch, label in enumerate(("L", "R")):
                block = scaled[ch]
                st = stats[label]
                for i, v in enumerate(block):
                    av = abs(v)
                    if av > st.float_peak:
                        st.float_peak = av
                        st.float_peak_at = emitted + i
                    if av > CLIP_LIMIT:
                        st.clip_count += 1
                        idx = emitted + i
                        if st.first_clip_at is None:
                            st.first_clip_at = idx
                        st.last_clip_at = idx
                        if len(st.clip_positions) < MAX_CLIP_RECORDS:
                            st.clip_positions.append(idx)
            writable = max(0, min(length, target_total - emitted))
            if writable:
                sink.write_frames(scaled[0][:writable], scaled[1][:writable])
            emitted += length

        def run_block(block_l: list[float], block_r: list[float],
                      is_last: bool) -> None:
            """处理一个长度 <= hop 的输入块（末块允许更短）。"""
            nonlocal out_carry
            source = (block_l, block_r)
            buf = [list(out_carry[ch]) + [0.0] * (n - carry_len)
                   for ch in (0, 1)]
            base = emitted
            for rt in self.runtimes:
                spec = rt.spec
                feed = source[spec.input_index]
                rt.consumed += len(feed)
                contrib = rt.convolver.convolve_block(feed)
                rt.account(contrib, base)
                oc = buf[spec.output_index]
                for i, v in enumerate(contrib):
                    oc[i] += v
            if is_last:
                # 末块：没有下一块了，缓冲里全部内容都是最终输出
                emit([list(buf[0]), list(buf[1])])
                out_carry = [[0.0] * carry_len for _ in range(2)]
            else:
                emit([buf[ch][:hop] for ch in (0, 1)])
                out_carry = [buf[ch][hop:] for ch in (0, 1)]

        with WavReader(cfg.input_path, expected_channels=2, role="输入") as reader:
            while True:
                frames = reader.read_frames(cfg.block_size)
                if not frames or all(len(f) == 0 for f in frames):
                    break
                if len(frames) != 2 or len(frames[0]) != len(frames[1]):
                    raise WavFormatError(
                        f"输入 {cfg.input_path} 读到残缺声道数据: "
                        f"左 {len(frames[0]) if len(frames) > 0 else 0} 帧, "
                        f"右 {len(frames[1]) if len(frames) > 1 else 0} 帧"
                    )
                input_total += len(frames[0])
                for ch in (0, 1):
                    pending[ch].extend(frames[ch])

                if not self.runtimes:
                    # 空路由：输出与输入等长的静音（original/full 等长，
                    # 因为没有响应就没有尾巴）
                    n_in = len(pending[0])
                    emit([[0.0] * n_in, [0.0] * n_in])
                    pending = [[], []]
                    continue

                while len(pending[0]) >= hop:
                    if len(pending[1]) < hop:
                        raise RuntimeError("左右声道待处理长度不同步")
                    block_l = pending[0][:hop]
                    block_r = pending[1][:hop]
                    del pending[0][:hop]
                    del pending[1][:hop]
                    run_block(block_l, block_r, is_last=False)

        if input_total != self.input_info.n_frames:
            raise WavFormatError(
                f"输入 {cfg.input_path} 实际读入 {input_total} 帧，"
                f"文件头声明 {self.input_info.n_frames} 帧"
            )

        if self.runtimes:
            # 末块：不足一个 hop 的残余输入（可能为空），卷积后连同
            # 最后一块 carry 一起输出，保留完整衰减尾部
            if pending[0] or pending[1]:
                if len(pending[0]) != len(pending[1]):
                    raise RuntimeError("左右声道末块长度不同步")
                run_block(pending[0], pending[1], is_last=True)
            else:
                # 输入恰好按 hop 整除：carry 即全部剩余输出
                emit([list(out_carry[0]), list(out_carry[1])])
                out_carry = [[0.0] * carry_len for _ in range(2)]

        if emitted < target_total:
            raise RuntimeError(
                f"输出长度不足: 已发射 {emitted}，目标 {target_total}"
            )
        written = sink.frames_written
        return stats, written

    # ------------------------------------------------------------------
    def build_reports(self, stats: dict[str, ChannelStats]) -> list[RouteReport]:
        by_name = {rt.spec.name: rt for rt in self.runtimes}
        reports: list[RouteReport] = []
        for spec in self.cfg.routes:
            rt = by_name.get(spec.name)
            if rt is None:
                reports.append(RouteReport(
                    name=spec.name, enabled=False,
                    input_channel=spec.input_channel,
                    output_channel=spec.output_channel,
                    response_path=None, response_frames=0,
                    delay_samples=spec.delay_samples, gain_linear=spec.gain,
                    effective_ir_length=0, input_frames_consumed=0,
                    contribution_peak=0.0, contribution_peak_at=None,
                ))
                continue
            resp_abs = self.cfg.resolve(spec.response_path)  # type: ignore[arg-type]
            reports.append(RouteReport(
                name=spec.name, enabled=True,
                input_channel=spec.input_channel,
                output_channel=spec.output_channel,
                response_path=resp_abs,
                response_frames=rt.response_frames,
                delay_samples=spec.delay_samples,
                gain_linear=spec.gain,
                effective_ir_length=len(rt.effective_ir),
                input_frames_consumed=rt.consumed,
                contribution_peak=rt.peak,
                contribution_peak_at=rt.peak_at,
            ))
        return reports


def _readback_peak(path: str) -> dict[str, dict]:
    """从写好的 WAV 读回 int16 峰值，作为独立核对。"""
    with WavReader(path, expected_channels=2, role="输出读回") as rr:
        info = rr.info
        peaks = {"L": {"peak": 0, "at": None}, "R": {"peak": 0, "at": None}}
        index = 0
        while True:
            frames = rr.read_frames(4096)
            if not frames or all(len(f) == 0 for f in frames):
                break
            for ch, label in enumerate(("L", "R")):
                for i, v in enumerate(frames[ch]):
                    iv = int(round(v * 32768.0))
                    if abs(iv) > peaks[label]["peak"]:
                        peaks[label]["peak"] = abs(iv)
                        peaks[label]["at"] = index + i
            index += len(frames[0])
    return {"info": info, "peaks": peaks}


def render(cfg: RenderConfig) -> RenderResult:
    """按配置执行渲染，写出 WAV 与 JSON 读回报告。"""
    started = time.perf_counter()
    engine = Engine(cfg)
    rate = engine.input_info.frame_rate  # type: ignore[union-attr]
    out_dir = os.path.dirname(cfg.output_path)
    os.makedirs(out_dir, exist_ok=True)
    tmp_path = cfg.output_path + ".tmp.wav"

    try:
        # 第一遍：单位增益，找出真实峰值与超限位置
        with StereoWriter(tmp_path, rate) as sink:
            stats, written = engine.process(sink, gain_scale=1.0)

        clipping = {label: st for label, st in stats.items() if st.clip_count}
        factor = 1.0
        if clipping:
            if cfg.on_clip == "error":
                detail = "; ".join(
                    f"{label} {st.clip_count} 处超限，"
                    f"首个位置采样 {st.first_clip_at}"
                    for label, st in clipping.items()
                )
                raise ClippingError(
                    f"输出超过 int16 满刻度（{detail}）。"
                    "可将 on_clip 设为 attenuate 让渲染器统一降增益，"
                    "或在配置中调低路由增益。",
                    stats=stats,
                )
            # attenuate：同一比例作用于整段、左右两个声道，不压平左右比例
            worst = max(st.float_peak for st in stats.values())
            factor = (CLIP_LIMIT * (1.0 - 1e-12)) / worst
            # 第二遍：渲染确定性逐采样相同，仅写入时统一乘 factor
            with StereoWriter(tmp_path, rate) as sink:
                stats, written = engine.process(sink, gain_scale=factor)
            residual = {label: st for label, st in stats.items()
                        if st.clip_count}
            if residual:
                raise ARenderError(
                    "统一降增益后仍检测到超限，属于渲染器内部错误: "
                    + ", ".join(residual)
                )

        os.replace(tmp_path, cfg.output_path)
    finally:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)

    readback = _readback_peak(cfg.output_path)
    route_reports = engine.build_reports(stats)
    result = RenderResult(
        output_path=cfg.output_path,
        frame_rate=rate,
        input_frames=engine.input_info.n_frames,  # type: ignore[union-attr]
        output_frames=written,
        tail_mode=cfg.tail_mode,
        on_clip=cfg.on_clip,
        attenuation_factor=factor,
        channels=stats,
        routes=route_reports,
        output_info=readback["info"],
        report_path="",
        elapsed_seconds=time.perf_counter() - started,
        shared_fft_size=engine.shared_n,
    )
    result.report_path = _write_report(cfg, result, readback)
    return result


def _write_report(cfg: RenderConfig, result: RenderResult,
                  readback: dict) -> str:
    def st_dict(st: ChannelStats) -> dict:
        return {
            "float_peak": st.float_peak,
            "float_peak_at_sample": st.float_peak_at,
            "clip_count": st.clip_count,
            "first_clip_at_sample": st.first_clip_at,
            "last_clip_at_sample": st.last_clip_at,
            "clip_positions": st.clip_positions,
            "positions_truncated": st.clip_count > len(st.clip_positions),
        }

    payload = {
        "input": {
            "path": cfg.input_path,
            "sample_rate_hz": result.frame_rate,
            "frames": result.input_frames,
            "channels": 2,
        },
        "output": {
            "path": result.output_path,
            "sample_rate_hz": result.output_info.frame_rate,
            "sample_width_bits": result.output_info.bits_per_sample,
            "channels": result.output_info.channels,
            "frames": result.output_frames,
            "readback_int16_peak": {
                label: {
                    "abs_sample": readback["peaks"][label]["peak"],
                    "at_sample": readback["peaks"][label]["at"],
                }
                for label in ("L", "R")
            },
        },
        "tail_mode": result.tail_mode,
        "on_clip": result.on_clip,
        "attenuation_factor": result.attenuation_factor,
        "block_size": cfg.block_size,
        "fft_size_shared": result.shared_fft_size,
        "elapsed_seconds": result.elapsed_seconds,
        "channels": {label: st_dict(st) for label, st in result.channels.items()},
        "routes": [
            {
                "name": r.name,
                "enabled": r.enabled,
                "input_channel": r.input_channel,
                "output_channel": r.output_channel,
                "response_path": r.response_path,
                "response_frames": r.response_frames,
                "delay_samples": r.delay_samples,
                "gain_linear": r.gain_linear,
                "effective_ir_length": r.effective_ir_length,
                "input_frames_consumed": r.input_frames_consumed,
                "contribution_peak": r.contribution_peak,
                "contribution_peak_at_sample": r.contribution_peak_at,
            }
            for r in result.routes
        ],
    }
    import json
    report_path = cfg.output_path + ".report.json"
    with open(report_path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    return report_path
