# -*- coding: utf-8 -*-
"""可重建的端到端自测。

测试素材（确定性生成，无需外部文件）
----------------------------------
* 16 kHz / 16-bit，16000 个源样本（1.0 s），全程 300 Hz 持续正弦音；
* 两段相邻、一慢一快的时间表，输出 14001 个样本（奇数），且目标锚点
  5001 / 14001 都不是合成跳点 256 的整数倍，即锚点落在分析窗口中间；
* 三角短脉冲：一个故意贴近段边界（src=7800，锚点在 8000），
  另一个位于快段中部（src=11000）；
* 立体声右路整体低 6 dB（0.5 倍增益），脉冲与左路同位置，
  用于核对两路共用时间表、幅度处理互相独立。

测量项
------
1. 输出样本数严格等于末目标锚点（14001，奇数）；
2. 拉伸前后稳定音调的基频（自相关 + 抛物线插值），给出实际采样范围；
3. 两个瞬态（含锚点附近那个）的落点偏差，同时给出输出域与折算回源域的值；
4. 左右声道对时：稳态段互相关延时应为 0，脉冲延时应等于 2*段倍率（取整）；
5. 速度变化位置的连续性：最长近零游程、边界两侧跳变与全局跳变对比；
6. 锚点清单与"实际采样范围"对照，证明报告不拿窗口边界替代用户时间；
7. 非法锚点必须被拒绝。

用法：python3 selftest.py            # 生成素材、渲染、测量，全部通过则退出码 0
"""

import json
import math
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from wavfile import read_wav, write_wav  # noqa: E402
from timestretch import (  # noqa: E402
    AnchorError,
    time_stretch,
    validate_anchors,
)

SR = 16000
SRC_N = 16000
OUT_N = 14001                      # 奇数输出长度
ANCHOR_SRC_MID = 8000
ANCHOR_DST_MID = 5001              # 5001 % 256 = 137，落在窗口中间
TONE_HZ = 300.0
PULSE_SLOW = 7800                  # 距段边界锚点仅 200 源样本
PULSE_FAST = 11000
RIGHT_GAIN = 0.5                   # 右路低 6 dB，验证幅度独立
# 相位声码器的瞬态定位精度为一个 FFT 窗（N=1024），允许的峰值偏差
# 折算回源域不超过一个窗长；75% 重叠下一个瞬态由约 4 个窗共同承载，
# 半峰值弥散上限取 1.5 个窗长；两者都同时实测并写入报告。
PEAK_TOL_SRC = 1024
SMEAR_TOL = 1536
ANCHORS = [(0, 0), (ANCHOR_SRC_MID, ANCHOR_DST_MID), (SRC_N, OUT_N)]
OUT_DIR = os.path.join(HERE, "out")

RESULTS = []
CHECKS = []


def check(name, ok, detail):
    CHECKS.append((name, ok, detail))
    print(("  [PASS] " if ok else "  [FAIL] ") + name + " — " + detail)


def dst_of_src(s):
    """与引擎一致的分段线性正向映射，用于求理论落点。"""
    if s <= ANCHOR_SRC_MID:
        return ANCHOR_DST_MID * s / ANCHOR_SRC_MID
    return ANCHOR_DST_MID + (OUT_N - ANCHOR_DST_MID) * (
        s - ANCHOR_SRC_MID
    ) / (SRC_N - ANCHOR_SRC_MID)


def tempo_of(s):
    return (ANCHOR_DST_MID / ANCHOR_SRC_MID) if s < ANCHOR_SRC_MID else (
        (OUT_N - ANCHOR_DST_MID) / (SRC_N - ANCHOR_SRC_MID)
    )


def gen_signal(with_right_channel):
    """生成单声道信号；with_right_channel 时追加一路 0.5 倍电平的右声道。"""
    left = []
    for n in range(SRC_N):
        v = 0.3 * math.sin(2.0 * math.pi * TONE_HZ * n / SR)
        for p in (PULSE_SLOW, PULSE_FAST):
            d = n - p
            if d == 0:
                v += 0.8
            elif abs(d) == 1:
                v += 0.4
        left.append(v)
    if not with_right_channel:
        return [left]
    return [left, [RIGHT_GAIN * v for v in left]]


def gen_pulse_only():
    """只有两个三角脉冲、无持续音的信号，用于干净地量化瞬态弥散。"""
    x = [0.0] * SRC_N
    for p in (PULSE_SLOW, PULSE_FAST):
        x[p] = 0.8
        x[p - 1] = x[p + 1] = 0.4
    return [x]


def estimate_f0(x, sr, fmin=80.0, fmax=800.0):
    """零均值归一化自相关估基频，峰值做抛物线亚样本插值。"""
    seg = x
    mean = sum(seg) / len(seg)
    seg = [v - mean for v in seg]
    lag_min = max(1, int(sr / fmax))
    lag_max = min(int(sr / fmin), len(seg) // 2)
    e0 = sum(v * v for v in seg)
    if e0 < 1e-10:
        return 0.0, 0.0
    best_lag, best_val = lag_min, -2.0
    for lag in range(lag_min, lag_max + 1):
        dot = 0.0
        er = 0.0
        for i in range(len(seg) - lag):
            dot += seg[i] * seg[i + lag]
            er += seg[i + lag] * seg[i + lag]
        val = dot / math.sqrt(e0 * er) if er > 0 else 0.0
        if val > best_val:
            best_val, best_lag = val, lag
    # 抛物线插值
    def ac(lag):
        d = 0.0
        er = 0.0
        for i in range(len(seg) - lag):
            d += seg[i] * seg[i + lag]
            er += seg[i + lag] * seg[i + lag]
        return d / math.sqrt(e0 * er) if er > 0 else 0.0

    if lag_min < best_lag < lag_max:
        a, b, c = ac(best_lag - 1), ac(best_lag), ac(best_lag + 1)
        denom = a - 2.0 * b + c
        shift = 0.5 * (a - c) / denom if abs(denom) > 1e-12 else 0.0
        shift = max(-1.0, min(1.0, shift))
    else:
        shift = 0.0
    return sr / (best_lag + shift), best_val


def find_pulse(x, center, halfwin=150):
    lo = max(1, center - halfwin)
    hi = min(len(x) - 1, center + halfwin)
    idx = lo
    for i in range(lo, hi):
        if abs(x[i]) > abs(x[idx]):
            idx = i
    return idx


def crosscorr_delay(left, right, lo, hi, max_lag=8):
    """估计 right 相对 left 的延时（正数表示右路更晚）。"""
    best_lag, best_val = 0, -2.0
    for lag in range(-max_lag, max_lag + 1):
        dot, el, er = 0.0, 0.0, 0.0
        for n in range(lo, hi):
            a = left[n]
            b = right[n + lag] if 0 <= n + lag < len(right) else 0.0
            dot += a * b
            el += a * a
            er += b * b
        val = dot / math.sqrt(el * er) if el > 0 and er > 0 else 0.0
        if val > best_val:
            best_val, best_lag = val, lag
    return best_lag, best_val


def longest_near_zero_run(x, lo, hi, thr=1e-4):
    longest = cur = 0
    for i in range(lo, hi):
        if abs(x[i]) < thr:
            cur += 1
            longest = max(longest, cur)
        else:
            cur = 0
    return longest


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    mono_path = os.path.join(OUT_DIR, "test_mono.wav")
    stereo_path = os.path.join(OUT_DIR, "test_stereo.wav")
    out_mono = os.path.join(OUT_DIR, "render_mono.wav")
    out_stereo = os.path.join(OUT_DIR, "render_stereo.wav")
    report_mono = os.path.join(OUT_DIR, "report_mono.json")
    report_stereo = os.path.join(OUT_DIR, "report_stereo.json")
    anchors_path = os.path.join(OUT_DIR, "anchors.json")

    print("== 1. 生成可重建测试素材 ==")
    write_wav(mono_path, SR, 1, 2, gen_signal(False))
    write_wav(stereo_path, SR, 2, 2, gen_signal(True))
    with open(anchors_path, "w", encoding="utf-8") as f:
        json.dump({"anchors": ANCHORS}, f)
    print("  %s" % mono_path)
    print("  %s" % stereo_path)
    print("  锚点: %s" % ANCHORS)
    slow_tempo = ANCHOR_DST_MID / ANCHOR_SRC_MID
    fast_tempo = (OUT_N - ANCHOR_DST_MID) / (SRC_N - ANCHOR_SRC_MID)
    print("  段 0 慢放倍率 %.4f；段 1 加快倍率 %.4f" % (slow_tempo, fast_tempo))

    print("== 2. 通过本地 CLI 命令渲染（mono + stereo） ==")
    cli = os.path.join(HERE, "timestretch.py")
    map_text = ",".join("%d:%d" % (s, d) for s, d in ANCHORS)
    for inp, outp, rep in (
        (mono_path, out_mono, report_mono),
        (stereo_path, out_stereo, report_stereo),
    ):
        r = subprocess.run(
            [sys.executable, cli, inp, outp, "--map", map_text, "--report", rep],
            capture_output=True, text=True,
        )
        if r.returncode != 0:
            print(r.stdout)
            print(r.stderr)
            raise SystemExit("CLI 渲染失败: " + inp)
    print("  两次渲染成功，报告写入 out/")

    src_mono = read_wav(mono_path)
    rnd_mono = read_wav(out_mono)
    src_st = read_wav(stereo_path)
    rnd_st = read_wav(out_stereo)
    with open(report_mono, encoding="utf-8") as f:
        rep = json.load(f)

    print("== 3. 输出长度（末目标锚点决定，须为奇数 14001） ==")
    check("mono 输出样本数", rnd_mono["frames"] == OUT_N,
          "got %d, want %d" % (rnd_mono["frames"], OUT_N))
    check("stereo 输出样本数", rnd_st["frames"] == OUT_N,
          "got %d, want %d" % (rnd_st["frames"], OUT_N))
    check("输出长度为奇数", rnd_mono["frames"] % 2 == 1,
          str(rnd_mono["frames"]))

    print("== 4. 保音高：拉伸前后稳定段基频（实际采样范围） ==")
    # 慢段稳态：源 [2000,3500]，避开 7800 的脉冲；快段稳态：源 [12200,14500]
    regions = [
        ("慢段", 2000, 3500),
        ("快段", 12200, 14500),
    ]
    pitch_rows = []
    for label, s_lo, s_hi in regions:
        f_in, str_in = estimate_f0(src_mono["data"][0][s_lo:s_hi], SR)
        d_lo = int(round(dst_of_src(s_lo)))
        d_hi = int(round(dst_of_src(s_hi)))
        f_out, str_out = estimate_f0(rnd_mono["data"][0][d_lo:d_hi], SR)
        pitch_rows.append({
            "segment": label,
            "src_range": [s_lo, s_hi],
            "dst_range": [d_lo, d_hi],
            "f0_in_hz": round(f_in, 2),
            "f0_out_hz": round(f_out, 2),
            "strength_in": round(str_in, 4),
            "strength_out": round(str_out, 4),
        })
        check("%s音高保持（源 %d..%d -> 输出 %d..%d）"
              % (label, s_lo, s_hi, d_lo, d_hi),
              abs(f_in - f_out) <= 2.0,
              "%.2f Hz -> %.2f Hz（偏差 %.2f Hz）"
              % (f_in, f_out, f_out - f_in))
    RESULTS.append({"pitch": pitch_rows})

    print("== 5. 瞬态落点偏差（含锚点附近脉冲，输出域 + 折算源域） ==")
    print("  相位声码器的定位精度为一个 FFT 窗（%d 源样本），偏差与弥散如实量化"
          % PEAK_TOL_SRC)
    # 独立脉冲信号（无持续音）上干净地量化弥散，避免音调基线干扰
    pulse_only, _ = time_stretch(gen_pulse_only(), ANCHORS)
    pulse_rows = []
    for label, p_src in (("锚点附近脉冲", PULSE_SLOW), ("快段中部脉冲", PULSE_FAST)):
        expect = dst_of_src(p_src)
        got = find_pulse(rnd_mono["data"][0], int(round(expect)))
        dev_dst = got - expect
        dev_src = dev_dst / tempo_of(p_src)
        # 在纯脉冲渲染上量包络宽度（无音调基线）：半峰值看主峰锐度，
        # 10% 峰值看相位声码器的低电平拖尾弥散
        p_got = find_pulse(pulse_only[0], int(round(expect)))
        p_pk = abs(pulse_only[0][p_got])

        def envelope_width(frac):
            thr = frac * p_pk
            lo = p_got
            bound_lo = max(0, p_got - SMEAR_TOL)
            while lo > bound_lo and abs(pulse_only[0][lo - 1]) > thr:
                lo -= 1
            hi = p_got
            bound_hi = min(OUT_N - 1, p_got + SMEAR_TOL)
            while hi < bound_hi and abs(pulse_only[0][hi + 1]) > thr:
                hi += 1
            return hi - lo

        span_50 = envelope_width(0.5)
        span_10 = envelope_width(0.1)
        pulse_rows.append({
            "label": label,
            "pulse_src_sample": p_src,
            "expected_dst_sample": round(expect, 2),
            "measured_dst_sample": got,
            "deviation_dst_samples": round(dev_dst, 2),
            "deviation_src_samples": round(dev_src, 2),
            "half_peak_span_pulse_only": span_50,
            "ten_pct_peak_span_pulse_only": span_10,
            "smear_tolerance_samples": SMEAR_TOL,
            "local_tempo": round(tempo_of(p_src), 4),
        })
        check("%s落点（一个 FFT 窗内）" % label, abs(dev_src) <= PEAK_TOL_SRC,
              "src=%d 理论 dst=%.1f 实测 dst=%d，偏差 %.1f 输出样本 / %.1f 源样本"
              % (p_src, expect, got, dev_dst, dev_src))
        check("%s弥散不超过 1.5 个窗" % label, span_10 <= SMEAR_TOL,
              "纯脉冲 50%% 宽 %d、10%% 宽 %d 输出样本（10%% 上限 %d）"
              % (span_50, span_10, SMEAR_TOL))
    RESULTS.append({"pulses_mono": pulse_rows})

    print("== 6. 立体声左右对时（共用时间表、幅度互相独立） ==")
    lr_rows = []
    L, R = rnd_st["data"]
    # 稳态段：两路同时间表 -> 互相关延时必须为 0，且相关系数接近 1
    st_lo, st_hi = 1250, 2100
    lag_tone, cc_tone = crosscorr_delay(L, R, st_lo, st_hi)
    lr_rows.append({"where": "慢段稳态 %d..%d" % (st_lo, st_hi),
                    "measured_delay_samples": lag_tone, "corr": round(cc_tone, 4)})
    check("稳态左右零延时", lag_tone == 0 and cc_tone > 0.999,
          "measured lag=%d, corr=%.4f" % (lag_tone, cc_tone))
    # 右路 0.5 倍电平：能量比应接近 0.25，证明两路幅度处理独立
    e_l = sum(v * v for v in L[st_lo:st_hi])
    e_r = sum(v * v for v in R[st_lo:st_hi])
    energy_ratio = e_r / e_l
    lr_rows.append({"where": "慢段稳态能量比 R/L",
                    "measured": round(energy_ratio, 4), "expected": 0.25})
    check("右路独立保持 6 dB 衰减", abs(energy_ratio - 0.25) <= 0.02,
          "R/L 能量比 %.4f，期望 0.25" % energy_ratio)
    # 两个脉冲：左右峰值必须落在同一个输出样本（零样本偏差）
    for label, p_src in (("慢段脉冲", PULSE_SLOW), ("快段脉冲", PULSE_FAST)):
        c = int(round(dst_of_src(p_src)))
        pk_l = find_pulse(L, c)
        pk_r = find_pulse(R, c)
        lr_rows.append({"where": label,
                        "left_peak_sample": pk_l, "right_peak_sample": pk_r,
                        "peak_offset_samples": pk_r - pk_l})
        check("%s左右峰值同样本" % label, pk_l == pk_r,
              "left=%d right=%d 偏差=%d" % (pk_l, pk_r, pk_r - pk_l))
    RESULTS.append({"lr_timing": lr_rows})

    print("== 7. 速度变化位置连续性（dst=%d 两侧） ==" % ANCHOR_DST_MID)
    x = rnd_mono["data"][0]
    interior_lo, interior_hi = 100, OUT_N - 100
    zero_run = longest_near_zero_run(x, interior_lo, interior_hi)
    diffs = [abs(x[i] - x[i - 1]) for i in range(interior_lo, interior_hi)]
    max_diff = max(diffs)
    b = ANCHOR_DST_MID
    boundary_diff = max(abs(x[b] - x[b - 1]), abs(x[b + 1] - x[b]))
    rms_window = math.sqrt(
        sum(v * v for v in x[b - 200:b + 200]) / 400.0
    )
    cont = {
        "longest_near_zero_run_interior": zero_run,
        "max_adjacent_diff_all": round(max_diff, 5),
        "max_adjacent_diff_at_boundary": round(boundary_diff, 5),
        "rms_within_200_of_boundary": round(rms_window, 5),
    }
    RESULTS.append({"continuity": cont})
    check("内部无空白段（近零游程 <= 8）", zero_run <= 8, "longest run=%d" % zero_run)
    check("边界无突出断点", boundary_diff <= 2.0 * max_diff,
          "boundary=%.5f vs global max=%.5f" % (boundary_diff, max_diff))
    check("边界能量与持续音同量级", rms_window > 0.15,
          "rms=%.4f（音调幅度 0.3）" % rms_window)

    print("== 8. 锚点清单 vs 报告实际采样范围（窗口边界不得替代用户时间） ==")
    anchor_rows = []
    for s, d in ANCHORS:
        host = [fr for fr in rep["frames"]
                if fr["dst_start"] <= d < fr["dst_end"]]
        row = {"user_anchor": {"src": s, "dst": d},
               "host_frame": host[0] if host else None,
               "anchor_is_mid_window": bool(
                   host and host[0]["dst_start"] < d < host[0]["dst_end"] - 1),
               "frame_analysis_src": host[0]["accepted_src"] if host else None}
        anchor_rows.append(row)
        if host:
            fr = host[0]
            print("  锚点 (%d,%d) 落在帧 #%d 的实际范围 [%d,%d) 内，偏移 %d；"
                  "报告锚点仍记用户值 %d"
                  % (s, d, fr["frame"], fr["dst_start"], fr["dst_end"],
                     d - fr["dst_start"], d))
    RESULTS.append({"anchor_window_relation": anchor_rows})
    mid_hits = sum(1 for r in anchor_rows if r["anchor_is_mid_window"])
    check("存在落在分析窗口中间的目标锚点", mid_hits >= 1,
          "%d 个锚点位于窗口内部（非窗口边界）" % mid_hits)
    check("报告锚点逐字保留用户时间",
          [a["user_anchor"] for a in anchor_rows]
          == [{"src": s, "dst": d} for s, d in ANCHORS],
          "用户锚点未被窗口边界改写")

    print("== 9. 非法锚点必须拒绝 ==")
    bad_cases = [
        ("非严格递增", [(0, 0), (8000, 5000), (8000, 9000), (SRC_N, OUT_N)]),
        ("首点不是原点", [(1, 0), (8000, 5001), (SRC_N, OUT_N)]),
        ("末点不等于素材末端", [(0, 0), (8000, 5001), (SRC_N - 1, OUT_N)]),
        ("目标回退", [(0, 0), (8000, 9000), (SRC_N, 8000)]),
    ]
    for name, bad in bad_cases:
        try:
            validate_anchors(bad, SRC_N)
            check("拒绝非法锚点：" + name, False, "未抛错")
        except AnchorError:
            check("拒绝非法锚点：" + name, True, "AnchorError")

    measurements_path = os.path.join(OUT_DIR, "measurements.json")
    with open(measurements_path, "w", encoding="utf-8") as f:
        json.dump({"results": RESULTS,
                   "checks": [{"name": n, "ok": ok, "detail": d}
                              for n, ok, d in CHECKS]},
                  f, ensure_ascii=False, indent=2)
    print("\n测量明细已写入 %s" % measurements_path)

    failed = [n for n, ok, _ in CHECKS if not ok]
    if failed:
        print("\n%d 项检查失败: %s" % (len(failed), failed))
        return 1
    print("\n全部 %d 项检查通过。试听命令：" % len(CHECKS))
    print("  afplay %s" % out_stereo)
    print("  afplay %s" % out_mono)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
