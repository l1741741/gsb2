"""自带合成测试信号。

信号结构（单声道 16-bit PCM，默认 48 kHz，共 4 秒）：
1. 纯噪声“无声辅音”段（低电平白噪，模拟起音前的气声）；
2. 带滑入、中心偏低、含周期性颤音的长音（可测、可修正）；
3. 只有噪声的对照段（标注存在但应被判为无声/无可靠音高，不参与修正）。

长音基频随时间：
    f(t) = f0 * (1 - drift) + vibrato
其中 drift 让中心频率系统性偏低（默认约 -35 cents），
vibrato 是 5.5 Hz、±45 cents 的正弦颤动，检验颤音保留能力。
"""

from __future__ import annotations

from pathlib import Path

import numpy as np

from .wavio import write_wav


def make_test_signal(
    out_wav: str | Path,
    out_labels: str | Path,
    sample_rate: int = 48000,
    base_f0: float = 220.0,
    drift_cents: float = -35.0,
    vibrato_rate: float = 5.5,
    vibrato_depth_cents: float = 45.0,
    seed: int = 48967,
) -> dict:
    """生成合成 WAV 与对应标注 CSV，返回各段采样范围。"""
    rng = np.random.default_rng(seed)
    sr = sample_rate

    noise1_len = int(0.4 * sr)        # 起始“辅音”噪声
    note_len = int(2.4 * sr)          # 长音
    gap_len = int(0.3 * sr)           # 长音与对照噪声之间的静音
    noise2_len = int(0.7 * sr)        # 只有噪声的对照段
    tail_len = int(0.2 * sr)
    total = noise1_len + note_len + gap_len + noise2_len + tail_len

    t = np.arange(total) / sr
    x = np.zeros(total, dtype=np.float64)

    # --- 噪声段（低电平白噪，幅度调制避免听起来像恒定嘶声）---
    # 电平控制在 -55 dBFS 无声门限之下，保证被分类为 SILENCE
    noise1 = rng.standard_normal(noise1_len)
    env1 = 0.5 + 0.5 * np.linspace(0.0, 1.0, noise1_len)
    x[:noise1_len] = 0.004 * env1 * noise1

    n0 = noise1_len
    n1 = n0 + note_len
    tt = t[n0:n1] - t[n0]

    # 中心偏低：drift_cents 的固定偏移 + 轻微的慢漂移
    center_cents = drift_cents + 12.0 * np.sin(2 * np.pi * 0.6 * tt)
    vibrato_cents = vibrato_depth_cents * np.sin(2 * np.pi * vibrato_rate * tt)
    inst_cents = center_cents + vibrato_cents
    inst_f0 = base_f0 * 2.0 ** (inst_cents / 1200.0)

    phase = 2 * np.pi * np.cumsum(inst_f0) / sr
    # 起始滑入：80 ms 内基频从 +180 cents 滑到目标（检验滑入保护）。
    # 用额外相位实现，保证频率连续、滑入过程仍可被基频检测跟踪。
    slide_len = int(0.08 * sr)
    slide = 180.0 * np.clip(1.0 - tt / (slide_len / sr), 0.0, 1.0) ** 2
    slide_phase = 2 * np.pi * np.cumsum(
        base_f0 * (2.0 ** (slide / 1200.0) - 1.0)
    ) / sr
    total_phase = phase + slide_phase
    # 谐波混合，基频能量占优，便于 MPM 锁定
    note = (
        1.0 * np.sin(total_phase)
        + 0.45 * np.sin(2 * total_phase + 0.3)
        + 0.22 * np.sin(3 * total_phase + 0.7)
        + 0.10 * np.sin(4 * total_phase + 1.1)
    )

    # 幅度包络：噪声辅音后平滑起音、稳定保持、结尾轻收
    amp = np.ones(note_len)
    attack = int(0.03 * sr)
    release = int(0.06 * sr)
    amp[:attack] = np.linspace(0.0, 1.0, attack) ** 2
    amp[-release:] = np.linspace(1.0, 0.0, release) ** 2
    note *= 0.55 * amp
    # 长音里混入极低电平呼吸噪声（门限之下），模拟真实录音
    note += 0.0012 * rng.standard_normal(note_len) * (1.0 - amp * 0.5)
    x[n0:n1] = note

    # 对照噪声段：两端在无声门限之下（SILENCE）；
    # 中间抬起一小节到门限之上但仍无周期性，专门制造 UNVOICED 帧
    g0 = n1 + gap_len
    g1 = g0 + noise2_len
    noise2 = 0.0015 * rng.standard_normal(noise2_len)
    mid0, mid1 = noise2_len // 3, 2 * noise2_len // 3
    noise2[mid0:mid1] = 0.012 * rng.standard_normal(mid1 - mid0)
    x[g0:g1] = noise2
    # 尾部极轻噪声
    x[g1:] = 0.001 * rng.standard_normal(total - g1)

    write_wav(str(out_wav), x, sr)

    # 标注：长音区间给目标频率；噪声对照段同样标注，检验无可靠音高判定
    labels = [
        (n0, n1, base_f0, "长音A"),
        (g0, g1, base_f0, "噪声对照"),
    ]
    with open(out_labels, "w", encoding="utf-8") as fh:
        fh.write("start,end,f0,name\n")
        for s, e, f0, name in labels:
            fh.write(f"{s},{e},{f0:.2f},{name}\n")

    return {
        "sample_rate": sr,
        "total_samples": total,
        "noise_consonant": (0, noise1_len),
        "note": (n0, n1),
        "gap": (n1, g0),
        "noise_label": (g0, g1),
        "base_f0": base_f0,
        "drift_cents": drift_cents,
        "vibrato_rate": vibrato_rate,
        "vibrato_depth_cents": vibrato_depth_cents,
    }
