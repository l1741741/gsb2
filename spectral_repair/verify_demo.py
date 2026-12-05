#!/usr/bin/env python3
"""verify_demo — 端到端自检: 重建样本 -> 修补 -> 逐项核对.

核对项:
  1. 样本可重建(同种子逐样本一致)
  2. 输出采样率/声道数/样本数/位深与输入一致
  3. 调换选区次序, 输出逐样本一致
  4. 目标频段(1800-2600Hz)在选区内被减弱, 且重叠处衰减量相加
  5. 持续音(220Hz)在选区内幅度保持稳定
  6. 触及文件起点的选区不影响文件末尾(末尾样本逐样本一致)
  7. 未被选中的声道逐样本保持原值
  8. 选区外的时间段样本逐样本保持原值
  9. 试听片段首尾能标回原时间
退出码 0 = 全部通过.
"""
from __future__ import annotations

import math
import sys
import tempfile
from pathlib import Path

import numpy as np
from scipy.io import wavfile

sys.path.insert(0, str(Path(__file__).parent))
import make_demo
import spectral_repair as sr_mod

FAILURES: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    mark = "PASS" if ok else "FAIL"
    print(f"  [{mark}] {name}" + (f"  ({detail})" if detail else ""))
    if not ok:
        FAILURES.append(name)


def band_rms_db(x: np.ndarray, fs: int, lo: float, hi: float) -> float:
    """x 在 lo-hi Hz 频带内的 RMS(dB)."""
    spec = np.abs(np.fft.rfft(x * np.hanning(len(x))))
    freqs = np.fft.rfftfreq(len(x), 1 / fs)
    mask = (freqs >= lo) & (freqs <= hi)
    power = np.sum(spec[mask] ** 2) / max(np.count_nonzero(mask), 1)
    return 10.0 * math.log10(max(power, 1e-30))


def tone_amplitude(x: np.ndarray, fs: int, freq: float) -> float:
    """用正交投影测单一频率成分的幅度."""
    t = np.arange(len(x)) / fs
    c = 2.0 / len(x)
    return math.hypot(c * np.sum(x * np.sin(2 * np.pi * freq * t)),
                      c * np.sum(x * np.cos(2 * np.pi * freq * t)))


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="spectral_repair_verify_"))
    print(f"工作目录 {tmp}")

    print("1. 样本可重建")
    a, b = make_demo.build(), make_demo.build()
    check("同种子两次生成逐样本一致", np.array_equal(a, b))

    wav_path = tmp / "demo.wav"
    wavfile.write(wav_path, make_demo.SR, a)
    sel_path = tmp / "sel.txt"
    sel_path.write_text(make_demo.SELECTIONS, encoding="utf-8")

    fs, data = wavfile.read(wav_path)
    regions = sr_mod.parse_selections(sel_path, 2)
    out = sr_mod.repair(data, fs, regions)
    out_i16 = sr_mod.to_original_dtype(out, data.dtype)
    out_path = tmp / "repaired.wav"
    wavfile.write(out_path, fs, out_i16)

    print("2. 输出格式与输入一致")
    fs2, data2 = wavfile.read(out_path)
    check("采样率一致", fs2 == fs, f"{fs2} vs {fs}")
    check("声道数一致", data2.ndim == 2 and data2.shape[1] == 2)
    check("样本数一致", len(data2) == len(data), f"{len(data2)} vs {len(data)}")
    check("位深一致", data2.dtype == data.dtype, f"{data2.dtype}")

    print("3. 选区次序不影响结果")
    out_rev = sr_mod.repair(data, fs, list(reversed(regions)))
    check("逆序选区输出逐样本一致",
          np.array_equal(sr_mod.to_original_dtype(out_rev, data.dtype), out_i16))

    print("4. 目标频段被减弱, 重叠处衰减相加")
    seg = slice(int(1.20 * fs), int(1.40 * fs))  # 两个中段选区的重叠核心区
    before_db = band_rms_db(data[seg, 0].astype(np.float64), fs, 1800, 2600)
    after_db = band_rms_db(out_i16[seg, 0].astype(np.float64), fs, 1800, 2600)
    atten = before_db - after_db
    check("L 声道重叠区 1800-2600Hz 减弱约 36dB(24+12)",
          30.0 < atten < 42.0, f"实测 {atten:.1f}dB")
    seg_r = slice(int(1.16 * fs), int(1.19 * fs))  # 只有 24dB 选区覆盖的 R 声道区
    atten_r = (band_rms_db(data[seg_r, 1].astype(np.float64), fs, 1800, 2600)
               - band_rms_db(out_i16[seg_r, 1].astype(np.float64), fs, 1800, 2600))
    check("R 声道非重叠区减弱约 24dB", 18.0 < atten_r < 30.0, f"实测 {atten_r:.1f}dB")
    report = sr_mod.report_regions(regions, 2)
    check("重叠报告给出实际总衰减", "实际最大总衰减" in report and "3" in report)
    for line in report.splitlines():
        if "实际最大总衰减" in line:
            print(f"        报告: {line.strip()}")

    print("5. 持续音保留")
    tone_before = tone_amplitude(data[seg, 0].astype(np.float64), fs, 220.0)
    tone_after = tone_amplitude(out_i16[seg, 0].astype(np.float64), fs, 220.0)
    rel = abs(tone_after - tone_before) / tone_before
    check("选区内 220Hz 持续音幅度变化 < 5%", rel < 0.05,
          f"{tone_before:.4f} -> {tone_after:.4f} ({rel:.2%})")

    print("6. 起点选区不影响文件末尾")
    tail = slice(int(3.5 * fs), len(data))
    check("末尾 0.5s 逐样本一致", np.array_equal(data[tail], out_i16[tail]))

    print("7. 未选中的声道逐样本保持")
    only_l = [sr_mod.Region(1.0, 2.0, 100, 5000, 20, 0.05, 100, (0,))]
    out_one = sr_mod.to_original_dtype(sr_mod.repair(data, fs, only_l), data.dtype)
    check("仅 L 选区时 R 声道逐样本一致", np.array_equal(data[:, 1], out_one[:, 1]))
    check("L 声道确实被处理", not np.array_equal(data[:, 0], out_one[:, 0]))

    print("8. 选区外时间段样本保持")
    quiet = slice(int(2.2 * fs), int(3.0 * fs))  # 远离所有选区及其渐变
    check("2.2-3.0s 逐样本一致", np.array_equal(data[quiet], out_i16[quiet]))

    print("9. 试听片段首尾标回原时间")
    msg = sr_mod.export_excerpt(out, fs, data.dtype, 1.0, 1.6, tmp / "clip.wav")
    print(f"        {msg}")
    named = tmp / "clip_1.000s-1.600s.wav"
    check("文件名标注原时间", named.exists())
    _, clip = wavfile.read(named)
    check("片段样本数正确", len(clip) == int(0.6 * fs), f"{len(clip)}")

    print("10. 频谱对比图")
    png = tmp / "before_after.png"
    sr_mod.plot_spectrograms(data, out_i16, fs, regions, png, len(data) / fs)
    check("频谱图已生成", png.exists() and png.stat().st_size > 10000)
    print(f"        频谱图 {png}")

    print()
    if FAILURES:
        print(f"共 {len(FAILURES)} 项未通过: {FAILURES}")
        return 1
    print("全部核对通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
