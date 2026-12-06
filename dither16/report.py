"""把转换结果组装为 JSON 报告并格式化为给声音编辑看的中文文本。"""
from __future__ import annotations

import json
import os

from .dither import MODE_LABELS_ZH, gain_tag


def _db_text(v) -> str:
    if v is None:
        return "  -∞  "
    return f"{v:7.2f}"


def build_report(
    *,
    input_path: str,
    info,
    args: dict,
    window: tuple[int, int],
    results: list[dict],
) -> dict:
    return {
        "tool": "dither16",
        "version": "1.0.0",
        "description": "24 位 PCM WAV → 16 位 PCM 试听版：量化/抖动/误差分析报告",
        "input": {
            "path": os.path.abspath(input_path),
            "basename": os.path.basename(input_path),
            "sample_rate": info.sample_rate,
            "channels": info.channels,
            "sampwidth_bits": info.sampwidth * 8,
            "frames": info.frames,
            "duration_sec": round(info.frames / info.sample_rate, 6),
            "channel_order": ["left", "right"] if info.channels == 2 else ["mono"],
        },
        "parameters": {
            "modes": args["modes"],
            "seed": args["seed"],
            "gain_db": args["gain_db"],
            "gain_linear": 10.0 ** (args["gain_db"] / 20.0),
            "block_size": args["block_size"],
            "analysis_window": {
                "start_frame": window[0],
                "end_frame": window[1],
                "start_sec": window[0] / info.sample_rate,
                "end_sec": window[1] / info.sample_rate,
            },
            "dither_stream": "splitmix64(seed, channel, global_frame, lane) 纯函数流",
            "round_rule": "round half away from zero",
            "error_definition": "e = y16_code - (x24/256 * gain_linear)，含削顶误差",
        },
        "versions": results,
    }


def write_report_files(report: dict, outdir: str, stem: str, gain_db: float) -> tuple[str, str]:
    json_path = os.path.join(outdir, f"report_{stem}.{gain_tag(gain_db)}.json")
    txt_path = os.path.join(outdir, f"report_{stem}.{gain_tag(gain_db)}.txt")
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2, allow_nan=False)
    with open(txt_path, "w", encoding="utf-8") as f:
        f.write(format_report_text(report))
    return json_path, txt_path


def format_report_text(report: dict) -> str:
    inp = report["input"]
    par = report["parameters"]
    lines: list[str] = []
    lines.append("=" * 78)
    lines.append("24 位 → 16 位 WAV 转换与量化误差比对报告")
    lines.append("=" * 78)
    lines.append(
        f"输入: {inp['basename']}  {inp['sample_rate']} Hz / "
        f"{inp['sampwidth_bits']} bit / {inp['channels']} 声道 / "
        f"{inp['frames']} 帧 ({inp['duration_sec']:.3f} s)"
    )
    lines.append(
        f"参数: 增益 {par['gain_db']:+.2f} dB (×{par['gain_linear']:.4f})，"
        f"种子 {par['seed']}，块长 {par['block_size']} 帧，"
        f"四舍五入规则=半数远离零"
    )
    w = par["analysis_window"]
    window_is_full = w["start_frame"] == 0 and w["end_frame"] == inp["frames"]
    lines.append(
        f"统计窗: 帧 [{w['start_frame']}, {w['end_frame']}) = "
        f"{w['start_sec']:.3f}–{w['end_sec']:.3f} s（输出 WAV 仍为全长度、逐帧对齐）"
    )
    lines.append(f"误差定义: {par['error_definition']}；幅度单位=16 位 LSB（码域 1.0）")

    for res in report["versions"]:
        lines.append("-" * 78)
        label = MODE_LABELS_ZH.get(res["mode"], res["mode"])
        seed_txt = f"种子 {res['seed']}" if res["mode"] in ("tpdf", "efb") else "不使用随机序列"
        lines.append(f"模式 {res['mode']} — {label}")
        lines.append(f"  {seed_txt}；输出: {res['output_wav']}")
        for ch in res["channels_report"]:
            name = "L(左)" if ch["channel"] == 0 and inp["channels"] == 2 else (
                "R(右)" if ch["channel"] == 1 else "M(单声道)"
            )
            win_clip_txt = ""
            if not window_is_full and "clipped_in_window" in ch:
                win_clip_txt = f"，统计窗内削顶 {ch['clipped_in_window']}"
            lines.append(
                f"  [{name}] 饱和采样(全片) {ch['clipped_samples']}{win_clip_txt} | "
                f"峰值 {ch['peak_code']:.4f} LSB ({_db_text(ch['peak_dbfs'])} dBFS) | "
                f"RMS {ch['rms_code']:.4f} LSB ({_db_text(ch['rms_dbfs'])} dBFS, "
                f"相对 1 LSB {_db_text(ch['rms_db_vs_1lsb'])} dB)"
            )
            if ch.get("bands"):
                lines.append("    分频段 RMS / 能量占比（Welch Hann, "
                             f"FFT {ch['bands'][0].get('fft_size')} 点, {ch['bands'][0].get('fft_frames')} 帧）:")
                for b in ch["bands"]:
                    lines.append(
                        f"      {b['label']:<16} RMS {b['rms_code']:8.4f} LSB "
                        f"({_db_text(b['rms_dbfs'])} dBFS)  能量占比 {b['energy_share'] * 100:6.2f}%"
                    )
        if res.get("error_correlation") is not None:
            lines.append(f"  左右声道实际误差 Pearson 相关: {res['error_correlation']:.6f}")
        else:
            lines.append("  左右声道误差相关: 不适用（窗口内某声道误差恒为零或单声道）")
        err = res.get("error_audition")
        if err:
            auto = "自动" if err.get("gain_auto") else "指定"
            lines.append(
                f"  误差校听 WAV: {err['path']}"
            )
            lines.append(
                f"    校听增益 {err['gain_db']:+.2f} dB（×{err['gain_linear']:.3f}，{auto}）；"
                f"覆盖窗 {err['window_start_frame']}–{err['window_end_frame']} 帧 / "
                f"{err['frames']} 帧；校听文件自身削顶样本 {err['audition_clipped_samples']}"
            )

    # 跨模式比对汇总
    lines.append("=" * 78)
    lines.append("跨模式比对汇总（同一输入 / 同一统计窗 / 同一种子）")
    lines.append("-" * 78)
    header = f"{'模式':<6} {'声道':<5} {'削顶全片':>10} {'峰值LSB':>9} {'RMS_LSB':>9} {'RMS_dBFS':>9} {'L/R相关':>9}"
    lines.append(header)
    for res in report["versions"]:
        corr = res.get("error_correlation")
        corr_txt = f"{corr:.4f}" if corr is not None else "  -  "
        for ch in res["channels_report"]:
            name = "L" if ch["channel"] == 0 and inp["channels"] == 2 else (
                "R" if ch["channel"] == 1 else "M"
            )
            rms_db = ch["rms_dbfs"]
            rms_db_txt = f"{rms_db:.2f}" if rms_db is not None else "-inf"
            lines.append(
                f"{res['mode']:<6} {name:<5} {ch['clipped_samples']:>10d} "
                f"{ch['peak_code']:>9.4f} {ch['rms_code']:>9.4f} "
                f"{rms_db_txt:>9} {corr_txt:>9}"
            )
    lines.append("=" * 78)
    lines.append("提示: RMS_LSB 即每 16 位 LSB 为单位的误差均方根；"
                 "对比 round 与 tpdf/efb 的 RMS 与频段能量即可核对抖动增加的底噪。")
    return "\n".join(lines) + "\n"
