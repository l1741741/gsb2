"""端到端验证脚本（不依赖 pytest，直接 python tests/verify_e2e.py 运行）。

验收点对应需求条目：
1. 输出与输入同长度；区间外样本逐点相同；重叠标注报具体两段
2. 逐时三态分类（silence/unvoiced/voiced）+ 频率范围限制 + 八度保护
3. 颤音保留（输出逐时 f0 仍含 5.5Hz 摆动）、起始滑入不被拉平、
   strength 与 max-shift 生效、未参与修正部分可核对
4. 修正后中心频率向目标收敛；报告数字与逐时 CSV 对得上；接缝可回听
5. 合成信号包含噪声辅音、周期颤音、纯噪声对照段
"""

from __future__ import annotations

import csv
import json
import os
import subprocess
import sys
import tempfile

import numpy as np

REPO_ROOT = os.path.dirname(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, REPO_ROOT)

from pitchtune import labels as label_mod
from pitchtune import pitch as pitch_mod
from pitchtune import synth as synth_mod
from pitchtune.wavio import read_wav, write_wav

PASS, FAIL = "PASS", "FAIL"
results: list[tuple[str, str, str]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    results.append((PASS if ok else FAIL, name, detail))


def cents(a: float, b: float) -> float:
    return 1200.0 * np.log2(a / b)


def track_file(path: str, seg, fmin=80, fmax=600):
    x, sr = read_wav(path)
    tr = pitch_mod.track_pitch(x, sr, [seg], f_min=fmin, f_max=fmax)
    return x, sr, tr


def main() -> int:
    work = tempfile.mkdtemp(prefix="pitchtune-e2e-")
    wav = os.path.join(work, "demo.wav")
    lab = os.path.join(work, "labels.csv")
    info = synth_mod.make_test_signal(wav, lab)
    x0, sr = read_wav(wav)
    note_s, note_e = info["note"]
    noise_s, noise_e = info["noise_label"]

    # ---- 需求 5：合成信号结构 ----
    check("合成信号为 48k 单声道", sr == 48000 and x0.ndim == 1)
    check("合成信号含噪声辅音段（区间外）",
          info["noise_consonant"][1] == note_s)
    check("长音与噪声对照段都在标注里",
          os.path.exists(lab) and len(label_mod.load_labels(lab)) == 2)

    # ---- 需求 1：重叠标注报具体两段 ----
    overlap_csv = os.path.join(work, "overlap.csv")
    with open(overlap_csv, "w") as fh:
        fh.write("start,end,f0,name\n")
        fh.write(f"{note_s},{note_e - 100},220,A\n")
        fh.write(f"{note_e - 200},{note_e + 500},220,B\n")
    try:
        label_mod.load_labels(overlap_csv)
        check("重叠标注必须报错", False, "未抛出异常")
    except label_mod.LabelOverlapError as exc:
        msg = str(exc)
        check("重叠标注必须报错且指出具体两段",
              "A" in msg and "B" in msg and str(note_e - 200) in msg, msg.replace("\n", " | "))

    # ---- 需求 2：三态分类与频率范围 ----
    tr0 = pitch_mod.track_pitch(
        x0, sr, [(note_s, note_e), (noise_s, noise_e)], f_min=80, f_max=600
    )
    states_note = [f.state for f in tr0.frames
                   if note_s <= f.center < note_e]
    states_noise = [f.state for f in tr0.frames
                    if noise_s <= f.center < noise_e]
    n_voice = sum(s == pitch_mod.FrameState.VOICED for s in states_note)
    n_sil = sum(s == pitch_mod.FrameState.SILENCE for s in states_noise)
    n_unv = sum(s == pitch_mod.FrameState.UNVOICED for s in states_noise)
    check("长音段绝大多数帧可修正", n_voice >= 0.95 * len(states_note),
          f"{n_voice}/{len(states_note)}")
    check("噪声对照段出现 SILENCE 帧", n_sil >= 10, f"{n_sil} frames")
    check("噪声对照段出现 UNVOICED 帧", n_unv >= 5, f"{n_unv} frames")
    check("区间外帧为 EXCLUDED",
          all(f.state == pitch_mod.FrameState.EXCLUDED
              for f in tr0.frames if f.center < note_s or f.center >= noise_e
              if not (note_s <= f.center < note_e)
              and not (noise_s <= f.center < noise_e)))

    # 频率范围限制：220Hz 长音及其次/倍频都不在 300~400 窗口内，
    # 该窗口中无可靠峰 -> 全部不可修正
    tr_lo = pitch_mod.track_pitch(x0, sr, [(note_s, note_e)], f_min=300, f_max=400)
    vo = [f for f in tr_lo.frames if note_s <= f.center < note_e]
    check("超出用户频率范围的帧不判定为可修正",
          all(f.state != pitch_mod.FrameState.VOICED for f in vo),
          f"300~400Hz 窗口 voiced={sum(f.state == pitch_mod.FrameState.VOICED for f in vo)}")

    # ---- 需求 2：单次倍频误判保护 ----
    raw_f0 = np.array([f.f0 for f in tr0.frames if note_s <= f.center < note_e
                       and f.state == pitch_mod.FrameState.VOICED])
    med = np.median(raw_f0)
    check("原始检测无整段八度错误（中位 f0 接近 220Hz）",
          abs(cents(med, 220.0)) < 30.0, f"median={med:.2f}Hz")

    # 信号级验证：稳定 220Hz 长音中插入一个 40ms 的 440Hz 高八度片段，
    # 跟踪结果不应被整段推高，跳变帧要么被八度纠正、要么降级为 UNVOICED
    t = np.arange(sr) / sr
    steady = 0.5 * np.sin(2 * np.pi * 220.0 * t)
    glitch_s, glitch_e = int(0.5 * sr), int(0.54 * sr)
    steady[glitch_s:glitch_e] = 0.5 * np.sin(
        2 * np.pi * 440.0 * (t[glitch_s:glitch_e] - t[glitch_s])
    )
    tr_g = pitch_mod.track_pitch(steady, sr, [(0, sr)], f_min=80, f_max=600)
    g_voiced = [f for f in tr_g.frames if f.state == pitch_mod.FrameState.VOICED]
    g_med = np.median([f.f0 for f in g_voiced])
    g_hi = [f for f in g_voiced if f.f0 > 350.0]
    g_fixed = [f for f in tr_g.frames if f.octave_fixed]
    check("单次高八度片段不把整段中位频率推高",
          abs(cents(g_med, 220.0)) < 20.0, f"median={g_med:.2f}Hz")
    check("倍频帧被纠正或剔除（无残留 >350Hz 的浊音帧）",
          len(g_hi) == 0, f"残留高八度帧 {len(g_hi)}，纠正 {len(g_fixed)} 帧")

    # ---- 需求 3/4：完整修正（max-shift=100，允许完全拉回）----
    fixed_wav = os.path.join(work, "fixed.wav")
    pitch_csv = os.path.join(work, "pitch.csv")
    report_json = os.path.join(work, "report.json")
    subprocess.run(
        [sys.executable, "-m", "pitchtune", "correct", wav, lab,
         "--out-wav", fixed_wav, "--pitch-csv", pitch_csv,
         "--report-json", report_json, "--f-min", "80", "--f-max", "600",
         "--max-shift-cents", "100", "--strength", "1.0"],
        check=True, cwd=REPO_ROOT)
    x1, sr1 = read_wav(fixed_wav)
    check("输出与输入样本数相同", x1.size == x0.size, f"{x1.size} vs {x0.size}")

    # 区间外原样保留
    outside = np.ones(x0.size, dtype=bool)
    for s, e in [(note_s, note_e), (noise_s, noise_e)]:
        outside[s:e] = False
    # 变调段有交叉淡化，淡化区在段内；区间外应严格相等
    max_outside_diff = float(np.max(np.abs(x1[outside] - x0[outside])))
    check("标注区间外样本逐点不变", max_outside_diff == 0.0,
          f"max abs diff={max_outside_diff}")
    # 噪声对照段（无可靠音高）也应与原信号一致
    max_noise_diff = float(np.max(np.abs(x1[noise_s:noise_e] - x0[noise_s:noise_e])))
    check("无可靠音高段不被修正", max_noise_diff < 1e-9,
          f"max abs diff={max_noise_diff:.2e}")

    # ---- 对输出重新跟踪基频，独立验收修正效果 ----
    _, _, tr1 = track_file(fixed_wav, (note_s, note_e))
    f_before = np.array([f.f0 for f in tr0.frames
                         if note_s <= f.center < note_e
                         and f.state == pitch_mod.FrameState.VOICED])
    f_after = np.array([f.f0 for f in tr1.frames
                        if note_s <= f.center < note_e
                        and f.state == pitch_mod.FrameState.VOICED])
    # 对齐长度（帧网格相同）
    n_common = min(f_before.size, f_after.size)
    f_before, f_after = f_before[:n_common], f_after[:n_common]
    # 慢变中心：对逐时 f0 做大窗口中值，压掉颤音
    def slow_center(arr, radius=15):
        return np.median([np.median(arr[max(0, i-radius):i+radius+1])
                          for i in range(arr.size)])
    cb, ca = slow_center(f_before), slow_center(f_after)
    check("修正后中心频率更接近目标",
          abs(cents(ca, 220.0)) < abs(cents(cb, 220.0)) - 10,
          f"{cb:.2f}Hz ({cents(cb,220):+.1f}c) -> {ca:.2f}Hz ({cents(ca,220):+.1f}c)")
    check("修正后中心频率落在目标 ±15 cents 内",
          abs(cents(ca, 220.0)) <= 15.0, f"{ca:.2f}Hz")

    # ---- 颤音保留：输出逐时 f0 的摆动幅度与输入同量级 ----
    def vibrato_depth(arr, radius=15):
        base = np.array([np.median(arr[max(0, i-radius):i+radius+1])
                         for i in range(arr.size)])
        return np.percentile(np.abs(cents(arr, base)), 90)
    vb, va = vibrato_depth(f_before), vibrato_depth(f_after)
    check("自然颤音保留（输出摆动 >= 输入的 70%）",
          va >= 0.7 * vb and va <= 1.3 * vb,
          f"depth {vb:.1f} -> {va:.1f} cents")

    # ---- 起始滑入保留：前 80ms 的输出与输入差异应显著小于稳定区 ----
    stable = slice(note_s + int(0.5 * sr), note_s + int(1.5 * sr))
    onset = slice(note_s, note_s + int(0.08 * sr))
    d_stable = np.mean(np.abs(x1[stable] - x0[stable]))
    d_onset = np.mean(np.abs(x1[onset] - x0[onset]))
    check("起始滑入/辅音区改动小于稳定修正区", d_onset < 0.5 * d_stable,
          f"onset={d_onset:.4f} stable={d_stable:.4f}")

    # ---- strength=0 时输出必须与输入完全一致 ----
    raw_wav = os.path.join(work, "raw.wav")
    subprocess.run(
        [sys.executable, "-m", "pitchtune", "correct", wav, lab,
         "--out-wav", raw_wav, "--strength", "0",
         "--f-min", "80", "--f-max", "600"],
        check=True, cwd=REPO_ROOT)
    xr, _ = read_wav(raw_wav)
    # 浮点域逐点相同；写回 16-bit PCM 带来一个量化步进（1/32768≈3.05e-5）的舍入
    qstep = 1.0 / 32768.0
    check("strength=0 输出与输入相同（容一个 16bit 量化步进）",
          np.max(np.abs(xr - x0)) <= qstep + 1e-12,
          f"max diff={np.max(np.abs(xr-x0)):.2e}")

    # ---- max-shift 截断验证：20 cents 门限下中心修正不超过约 20 cents ----
    cap_wav = os.path.join(work, "cap.wav")
    subprocess.run(
        [sys.executable, "-m", "pitchtune", "correct", wav, lab,
         "--out-wav", cap_wav, "--max-shift-cents", "20",
         "--f-min", "80", "--f-max", "600"],
        check=True, cwd=REPO_ROOT)
    xc, _, trc = track_file(cap_wav, (note_s, note_e))
    fc = np.array([f.f0 for f in trc.frames
                   if note_s <= f.center < note_e
                   and f.state == pitch_mod.FrameState.VOICED])[:n_common]
    cc = slow_center(fc)
    check("max-shift=20 时中心修正被限制在 ~20 cents",
        abs(cents(cc, cb)) <= 25.0, f"delta={cents(cc, cb):+.1f} cents")

    # ---- 需求 4：报告与 CSV 数字相互核对 ----
    report = json.load(open(report_json))
    seg0 = report["segments"][0]
    rows = list(csv.DictReader(open(pitch_csv)))
    note_rows = [r for r in rows if note_s <= int(r["center_sample"]) < note_e]
    csv_max = max(abs(float(r["applied_shift_cents"])) for r in note_rows)
    check("报告最大改变量与 CSV 逐帧最大值一致",
          abs(csv_max - abs(seg0["max_shift_cents"])) < 0.5,
          f"json={seg0['max_shift_cents']:.2f} csv={csv_max:.2f}")
    csv_voiced = sum(r["state"] == "voiced" for r in note_rows)
    check("报告浊音帧数与 CSV 一致",
          csv_voiced == seg0["voiced_frames"], f"{csv_voiced} vs {seg0['voiced_frames']}")
    # corrected_f0 = f0 * 2^(shift/1200)
    sample_row = next(r for r in note_rows if float(r["f0_hz"]) > 0)
    expect = float(sample_row["f0_hz"]) * 2 ** (
        float(sample_row["applied_shift_cents"]) / 1200.0)
    check("CSV corrected_f0 与 f0/shift 自洽",
          abs(expect - float(sample_row["corrected_f0_hz"])) < 1e-3)
    check("报告段中心修正方向正确（向 220Hz 收敛）",
          seg0["center_before_hz"] < seg0["center_after_hz"]
          and abs(seg0["center_after_hz"] - 220.0) < 1.0)

    # ---- 接缝可回听：段边界两侧无突变（差分能量与输入同量级）----
    for b in (note_s, note_e, noise_s, noise_e):
        edge_in = np.diff(x1[b-5:b+5])
        edge_ref = np.diff(x0[b-5:b+5])
        check(f"接缝 {b} 无异常跳变",
              np.max(np.abs(edge_in)) <= np.max(np.abs(edge_ref)) + 0.05,
              f"out={np.max(np.abs(edge_in)):.3f} in={np.max(np.abs(edge_ref)):.3f}")

    width = max(len(n) for n, _, _ in results) + 2
    n_fail = 0
    for status, name, detail in results:
        print(f"{status:4s} {name.ljust(width)} {detail}")
        n_fail += status == FAIL
    print(f"\n{len(results) - n_fail}/{len(results)} passed")
    return 1 if n_fail else 0


if __name__ == "__main__":
    raise SystemExit(main())
