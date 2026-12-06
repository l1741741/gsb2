"""``dither_wav verify``：用生成的三段式样片自动核对题面全部关键性质。

检查项：
1. 样片格式（24-bit / 立体声 / 48 kHz / 帧数与段表）；
2. 四种模式在任意块长（含 1）下输出逐样本一致，同种子可重现，
   抖动模式换种子输出改变；
3. 左右抖动序列独立、同帧号纯函数可重现；
4. tail 窗：round 左右误差相关≈1，tpdf/efb≈0；
5. silence 窗：round 误差全零，tpdf 出现 ±1 LSB 底噪且 RMS≈0.5 LSB；
6. 全片削顶：0 dB 时左声道 0、右声道 >0；+6/+12 dB 右声道削顶单调增加；
7. 误差校听 WAV 窗长/增益正确；
8. 子进程跑通 ``make-fixture`` 与 ``convert``（含报告与误差 WAV 落盘）。
"""
from __future__ import annotations

import glob
import os
import subprocess
import sys
import tempfile

from .dither import (
    DEFAULT_SEED,
    MODE_EFB,
    MODE_ROUND,
    MODE_TPDF,
    MODES,
    tpdf_dither,
)
from .fixture import write_fixture
from .pipeline import process_file, render_error_wav
from .wavio import read_s16_interleaved, read_wav_info


def _pearson_simple(xs, ys) -> float:
    n = len(xs)
    mx = sum(xs) / n
    my = sum(ys) / n
    cov = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    vx = sum((x - mx) ** 2 for x in xs)
    vy = sum((y - my) ** 2 for y in ys)
    if vx == 0 or vy == 0:
        return float("nan")
    return cov / (vx ** 0.5 * vy ** 0.5)


def run_verify(workdir: str | None = None, fixture: str | None = None) -> int:
    tmp = workdir or tempfile.mkdtemp(prefix="dither16-verify-", dir=os.environ.get("TMPDIR"))
    os.makedirs(tmp, exist_ok=True)
    passes = 0
    failures: list[tuple[str, str]] = []

    def check(name: str, cond: bool, detail: str = "") -> None:
        nonlocal passes
        if cond:
            passes += 1
            print(f"  PASS  {name}")
        else:
            failures.append((name, detail))
            print(f"  FAIL  {name}  {detail}")

    print("[1/8] 生成/读取三段式自检样片")
    if fixture:
        fx = fixture
        sidecar = None
    else:
        fx = os.path.join(tmp, "fixture_24bit_stereo.wav")
        sidecar = write_fixture(fx, 48000)

    info = read_wav_info(fx)
    check("样片为 24 位 PCM", info.sampwidth == 3, f"sampwidth={info.sampwidth}")
    check("样片为立体声", info.channels == 2, f"channels={info.channels}")
    check("样片采样率 48000", info.sample_rate == 48000, f"rate={info.sample_rate}")
    expected_frames = 220800
    check(
        f"样片总帧数 {expected_frames}（2.0+0.6+2.0 s）",
        info.frames == expected_frames,
        f"frames={info.frames}",
    )
    if sidecar is not None:
        sec = sidecar["sections"]
        check(
            "段表边界 tail/silence/right_full",
            sec["tail"]["end_frame"] == 96000
            and sec["silence"]["start_frame"] == 96000
            and sec["silence"]["end_frame"] == 124800
            and sec["right_full"]["start_frame"] == 124800
            and sec["right_full"]["end_frame"] == 220800,
            str(sec),
        )

    tail_win = (0, 96000)
    silence_win = (96000, 124800)
    right_win = (124800, 220800)

    print("[2/8] 跨块逐样本一致性与种子重现（四种模式）")
    for mode in MODES:
        ref_path = os.path.join(tmp, f"ref_{mode}.wav")
        ref_res = process_file(
            fx, mode, seed=DEFAULT_SEED, gain_db=0.0, block_size=4096,
            out_wav_path=ref_path, analyze_bands=False,
        )
        ref_codes = read_s16_interleaved(ref_path)
        check(f"{mode}: 输出样本数 = 帧数×声道", len(ref_codes) == info.frames * 2,
              f"got {len(ref_codes)}")
        # 输出 WAV 头参数
        import wave as _wave
        with _wave.open(ref_path, "rb") as w:
            hdr_ok = (
                w.getsampwidth() == 2 and w.getnchannels() == 2
                and w.getframerate() == 48000 and w.getnframes() == info.frames
            )
        check(f"{mode}: 输出 16 位/立体声/48k/帧数不变", hdr_ok)

        for bs in (1, 2, 7, 64, 4095):
            p = os.path.join(tmp, f"blk_{mode}_{bs}.wav")
            process_file(
                fx, mode, seed=DEFAULT_SEED, gain_db=0.0, block_size=bs,
                out_wav_path=p, analyze_bands=False,
            )
            got = read_s16_interleaved(p)
            check(f"{mode}: 块长 {bs} 与块长 4096 逐样本一致", got == ref_codes)

        # 同种子同块长重复
        p_rep = os.path.join(tmp, f"rep_{mode}.wav")
        process_file(
            fx, mode, seed=DEFAULT_SEED, gain_db=0.0, block_size=123,
            out_wav_path=p_rep, analyze_bands=False,
        )
        check(f"{mode}: 同种子重复转换一致", read_s16_interleaved(p_rep) == ref_codes)

        if mode in (MODE_TPDF, MODE_EFB):
            p_seed = os.path.join(tmp, f"seed_{mode}.wav")
            process_file(
                fx, mode, seed=DEFAULT_SEED + 1, gain_db=0.0, block_size=256,
                out_wav_path=p_seed, analyze_bands=False,
            )
            check(f"{mode}: 换种子输出不同", read_s16_interleaved(p_seed) != ref_codes)

    print("[3/8] 左右声道抖动序列独立性与纯函数重现")
    seq_l = [tpdf_dither(DEFAULT_SEED, 0, i) for i in range(4096)]
    seq_r = [tpdf_dither(DEFAULT_SEED, 1, i) for i in range(4096)]
    check("左右 TPDF 序列不相同", seq_l != seq_r)
    corr_d = _pearson_simple(seq_l, seq_r)
    check(f"左右抖动序列相关≈0（r={corr_d:.4f}）", abs(corr_d) < 0.05)
    check(
        "同 (种子,声道,帧号) 抖动值可重现",
        tpdf_dither(DEFAULT_SEED, 0, 12345) == tpdf_dither(DEFAULT_SEED, 0, 12345),
    )
    check(
        "TPDF 取值范围 [-1, 1]",
        all(-1.0 <= v <= 1.0 for v in seq_l + seq_r),
    )

    print("[4/8] tail 衰减正弦窗：左右误差相关性")
    m_round_tail = process_file(fx, MODE_ROUND, seed=DEFAULT_SEED, window=tail_win)
    c_round = m_round_tail["error_correlation"]
    check(f"round tail 左右误差完全相关（r={c_round}）",
          c_round is not None and abs(c_round - 1.0) < 1e-9)
    r0 = m_round_tail["channels_report"][0]
    check("round tail 误差峰值 ≤ 0.5 LSB", r0["peak_code"] <= 0.5 + 1e-12,
          f"peak={r0['peak_code']}")
    check("round tail 误差 RMS > 0（信号跨越 LSB）", r0["rms_code"] > 0.0,
          f"rms={r0['rms_code']}")

    m_tpdf_tail = process_file(fx, MODE_TPDF, seed=DEFAULT_SEED, window=tail_win)
    c_tpdf = m_tpdf_tail["error_correlation"]
    check(f"tpdf tail 左右误差相关≈0（r={c_tpdf:.4f}）",
          c_tpdf is not None and abs(c_tpdf) < 0.05)
    m_efb_tail = process_file(fx, MODE_EFB, seed=DEFAULT_SEED, window=tail_win)
    c_efb = m_efb_tail["error_correlation"]
    check(f"efb tail 左右误差相关≈0（r={c_efb:.4f}）",
          c_efb is not None and abs(c_efb) < 0.05)
    n_bands = len(m_round_tail["channels_report"][0]["bands"])
    check(f"分频段能量输出 {n_bands} 个频段", n_bands >= 6, f"bands={n_bands}")

    print("[5/8] silence 静音窗：零输入行为与抖动底噪")
    m_round_sil = process_file(fx, MODE_ROUND, seed=DEFAULT_SEED, window=silence_win)
    for c in range(2):
        ch = m_round_sil["channels_report"][c]
        check(f"round 静音窗 声道{c} 误差全零", ch["peak_code"] == 0.0 and ch["rms_code"] == 0.0)
    m_tpdf_sil = process_file(fx, MODE_TPDF, seed=DEFAULT_SEED, window=silence_win)
    st0 = m_tpdf_sil["channels_report"][0]
    check(
        f"tpdf 静音窗 RMS≈0.5 LSB（实测 {st0['rms_code']:.4f}）",
        0.35 < st0["rms_code"] < 0.65,
    )
    check("tpdf 静音窗峰值 ≤ 1 LSB", st0["peak_code"] <= 1.0 + 1e-12,
          f"peak={st0['peak_code']}")
    check("tpdf 静音窗内无削顶（全片削顶计数来自满幅段）",
          all(c["clipped_in_window"] == 0 for c in m_tpdf_sil["channels_report"]),
          str([c["clipped_in_window"] for c in m_tpdf_sil["channels_report"]]))
    m_efb_sil = process_file(fx, MODE_EFB, seed=DEFAULT_SEED, window=silence_win)
    se0 = m_efb_sil["channels_report"][0]
    check(f"efb 静音窗有抖动/整形误差（RMS={se0['rms_code']:.4f}）", se0["rms_code"] > 0.2)
    check("efb 静音窗峰值有界 ≤ 2.5 LSB", se0["peak_code"] <= 2.5 + 1e-9,
          f"peak={se0['peak_code']}")

    print("[6/8] right_full 满幅段：每声道削顶计数与增益对照")
    m0 = process_file(fx, MODE_ROUND, seed=DEFAULT_SEED, gain_db=0.0, analyze_bands=False)
    clip0_l = m0["channels_report"][0]["clipped_samples"]
    clip0_r = m0["channels_report"][1]["clipped_samples"]
    check(f"0 dB round：左声道削顶=0（实测 {clip0_l}）", clip0_l == 0)
    check(f"0 dB round：右声道削顶 > 0（实测 {clip0_r}）", clip0_r > 0)

    m6 = process_file(fx, MODE_ROUND, seed=DEFAULT_SEED, gain_db=6.0, analyze_bands=False)
    clip6_r = m6["channels_report"][1]["clipped_samples"]
    clip6_l = m6["channels_report"][0]["clipped_samples"]
    check(f"+6 dB：右声道削顶 {clip6_r} > 0 dB 的 {clip0_r}", clip6_r > clip0_r)
    check(f"+6 dB：左声道仍无削顶（实测 {clip6_l}）", clip6_l == 0)

    m12 = process_file(fx, MODE_ROUND, seed=DEFAULT_SEED, gain_db=12.0, analyze_bands=False)
    clip12_r = m12["channels_report"][1]["clipped_samples"]
    clip12_l = m12["channels_report"][0]["clipped_samples"]
    check(f"+12 dB：右声道削顶 {clip12_r} > +6 dB 的 {clip6_r}", clip12_r > clip6_r)
    check(f"+12 dB：左声道尾音仍远低于满幅、削顶=0（实测 {clip12_l}）", clip12_l == 0)

    mt = process_file(fx, MODE_TPDF, seed=DEFAULT_SEED, gain_db=0.0, analyze_bands=False)
    check("tpdf 全片右声道也记录到削顶",
          mt["channels_report"][1]["clipped_samples"] > 0)

    me6 = process_file(fx, MODE_EFB, seed=DEFAULT_SEED, gain_db=6.0, analyze_bands=False)
    clip_efb6_r = me6["channels_report"][1]["clipped_samples"]
    check(
        f"+6 dB EFB 反馈不风积：右削顶 {clip_efb6_r} 与 round 的 {clip6_r} 同量级",
        50000 < clip_efb6_r < 80000,
        f"efb={clip_efb6_r}, round={clip6_r}",
    )
    check(
        f"+6 dB EFB 右声道误差 RMS 由削顶主导且不失控（{me6['channels_report'][1]['rms_code']:.0f} LSB）",
        me6["channels_report"][1]["rms_code"] < 30000,
    )

    print("[7/8] 误差校听 WAV（窗长与增益）")
    err_path = os.path.join(tmp, "error_tpdf_tail_72db.wav")
    einfo = render_error_wav(
        fx, MODE_TPDF, seed=DEFAULT_SEED, window=tail_win,
        out_wav_path=err_path, error_gain_spec=72.0,
    )
    err_codes = read_s16_interleaved(err_path)
    check("误差 WAV 样本数 = tail 窗帧数×2", len(err_codes) == tail_win[1] * 2,
          f"got {len(err_codes)}")
    check("误差校听增益记录为 +72 dB", abs(einfo["gain_db"] - 72.0) < 1e-9,
          f"gain={einfo['gain_db']}")
    check("+72 dB 校听误差存在非零样本", any(c != 0 for c in err_codes))

    err_auto = os.path.join(tmp, "error_efb_tail_auto.wav")
    einfo_auto = render_error_wav(
        fx, MODE_EFB, seed=DEFAULT_SEED, window=tail_win,
        out_wav_path=err_auto, error_gain_spec="auto",
    )
    check("auto 增益为正且不超过 +90 dB",
          einfo_auto["gain_db"] > 0 and einfo_auto["gain_db"] <= 90.0 + 1e-9,
          f"gain={einfo_auto['gain_db']:.2f}")
    check("auto 误差 WAV 已落盘且窗长正确",
          os.path.exists(err_auto)
          and len(read_s16_interleaved(err_auto)) == tail_win[1] * 2)

    print("[8/8] 子进程冒烟：dither_wav.py make-fixture / convert")
    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    shim = os.path.join(repo_root, "dither_wav.py")
    cli_dir = os.path.join(tmp, "cli")
    os.makedirs(cli_dir, exist_ok=True)
    fx_cli = os.path.join(cli_dir, "cli_fixture.wav")
    r1 = subprocess.run(
        [sys.executable, shim, "make-fixture", "-o", fx_cli],
        capture_output=True, text=True,
    )
    check("CLI make-fixture 退出码 0", r1.returncode == 0, r1.stderr[-400:])
    check("CLI 样片文件存在", os.path.exists(fx_cli))

    out_dir = os.path.join(cli_dir, "out")
    r2 = subprocess.run(
        [
            sys.executable, shim, "convert", fx_cli, "-o", out_dir,
            "--modes", "round,tpdf,efb", "--seed", "42", "--block-size", "17",
            "--window", "0:96000", "--save-error", "--error-gain-db", "72",
        ],
        capture_output=True, text=True,
    )
    check("CLI convert 退出码 0", r2.returncode == 0, r2.stderr[-800:])
    reports = sorted(glob.glob(os.path.join(out_dir, "report_*.json")))
    check("报告 JSON 已生成", len(reports) == 1, str(reports))
    if reports:
        import json as _json
        with open(reports[0], encoding="utf-8") as f:
            rep = _json.load(f)
        check("报告含 3 个模式版本", len(rep["versions"]) == 3)
        missing = [v["output_wav"] for v in rep["versions"]
                   if not os.path.exists(v["output_wav"])]
        check("报告中每个输出 WAV 都存在", not missing, str(missing))
        err_wavs = glob.glob(os.path.join(out_dir, "*.error.*.wav"))
        check("3 个误差校听 WAV 已生成", len(err_wavs) == 3, f"{len(err_wavs)}")
        txt_reports = glob.glob(os.path.join(out_dir, "report_*.txt"))
        check("中文文本报告已生成", len(txt_reports) == 1)

    print()
    print(f"verify 完成：通过 {passes} 项，失败 {len(failures)} 项。工作目录 {tmp}")
    if failures:
        print("失败明细：")
        for name, detail in failures:
            print(f"  - {name} :: {detail}")
        return 1
    print("全部关键性质检查通过。")
    return 0
