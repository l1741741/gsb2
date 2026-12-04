#!/usr/bin/env python3
"""生成小样并运行端到端核对（同时是需求 6 的可复现验证脚本）。

运行:  python3 scripts/verify_samples.py

它会:
  1. 调用 make_samples 生成 samples/*.wav；
  2. 用 duckmix 管线跑 5 个用例（负偏移裁切 / 短停顿保持 / 回升途中恢复说话 /
     对白跨过免压低区间 / 混音削波不回绕），产物在 samples/out/<case>/；
  3. 对报告、增益段连续性、免压低对齐、输出样本做断言并打印核对清单；
  4. 任一断言失败则以非零码退出。

每个用例目录下都有 review.html，可用浏览器打开试听并核对。
"""

from __future__ import annotations

import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import make_samples  # noqa: E402
from duckmix.planner import check_continuity  # noqa: E402
from duckmix.pipeline import run_mix  # noqa: E402
from duckmix.wavio import read_int16_samples, read_wav  # noqa: E402

SAMPLES = os.path.join(ROOT, "samples")
OUT_ROOT = os.path.join(SAMPLES, "out")
D = 10.0 ** (-12.0 / 20.0)  # -12 dB ≈ 0.2512


class Report:
    def __init__(self):
        self.results = []

    def check(self, label: str, ok: bool, detail: str = "") -> bool:
        self.results.append((label, bool(ok), detail))
        return bool(ok)


def run_case(case: dict) -> Report:
    rep = Report()
    outdir = os.path.join(OUT_ROOT, case["name"])
    protect = case.get("protect", [])
    result = run_mix(
        dialogue_path=os.path.join(SAMPLES, case["dialogue"]),
        ambient_path=os.path.join(SAMPLES, "ambient.wav"),
        outdir=outdir,
        name=case["name"],
        protect_sec=protect,
        mode=case.get("mode", "both"),
        title=case["name"],
        **case.get("opts", {}),
    )
    report = result.report
    auto = result.automation
    sr = report["output"]["sr"]

    rep.check(
        "输出长度以底声为准 (6.50s)",
        abs(report["output"]["duration_sec"] - 6.5) < 1e-6
        and report["output"]["frames"] == int(round(6.5 * sr)),
        f"duration={report['output']['duration_sec']:.4f}",
    )
    rep.check("产物文件齐全 (wav/report/csv/html)",
              all(os.path.exists(report["outputs"][k]) for k in
                  ("mix", "ambient", "review", "report_json", "triggers_csv", "gain_csv")),
              outdir)

    kind = case["name"]

    if kind == "neg_offset":
        trigs = report["trigger_intervals"]
        rep.check("负偏移样本数 = -0.9s",
                  report["options"]["dialogue_offset_samples"] == -int(round(0.9 * sr)),
                  str(report["options"]["dialogue_offset_samples"]))
        rep.check("头部标记音被裁掉：只剩 1 个触发区间（主语段从输出 0s 开始）",
                  len(trigs) == 1, f"triggers={[(round(t['start_sec'],3), round(t['end_sec'],3)) for t in trigs]}")
        if trigs:
            t0, t1 = trigs[0]["start_sec"], trigs[0]["end_sec"]
            rep.check("首个触发落在主语段映射位置附近 (0.05–0.50s)",
                      0.05 <= t0 <= 0.50, f"start={t0:.3f}")
            rep.check("触发结束在主语段+保持之后 (1.5–2.4s)",
                      1.5 <= t1 <= 2.4, f"end={t1:.3f}")
        # 直接核对映射数学：输出 n=0 对应对白 j=+0.9s；标记音 j<0.25s 永远映射不到输出
        off = report["options"]["dialogue_offset_samples"]
        j_at_0 = 0 - off
        rep.check("偏移映射方向正确 (输出0 -> 对白0.90s)",
                  abs(j_at_0 - int(round(0.9 * sr))) <= 1, f"j(0)={j_at_0}")
        rep.check("头部标记区间全部落在输出坐标 <0",
                  all((j + off) < 0 for j in range(0, int(0.25 * sr))),
                  "marker [0,0.25s] -> output [-0.90,-0.65s]")

    elif kind == "short_pause":
        trigs = report["trigger_intervals"]
        rep.check("0.12s 短停顿未拆分段：恰有 1 个触发区间",
                  len(trigs) == 1, f"triggers={[(round(t['start_sec'],3), round(t['end_sec'],3)) for t in trigs]}")
        if trigs:
            t = trigs[0]
            rep.check("触发覆盖整段（起点 ~0.7s）",
                      0.55 <= t["start_sec"] <= 0.95, f"start={t['start_sec']:.3f}")
            rep.check("语段结束+保持后才解除（end > 3.7s）",
                      t["end_sec"] > 3.7, f"end={t['end_sec']:.3f}")
        gains = {tt: auto.gain_at(int(round(tt * sr))) for tt in (1.84, 1.88, 1.91)}
        rep.check("停顿期间底声保持压低 (g <= 0.30)",
                  all(g <= 0.30 for g in gains.values()),
                  " ".join(f"{t}s:g={g:.4f}" for t, g in gains.items()))
        in_pause = [auto.gain_at(n) for n in range(int(1.80 * sr), int(1.92 * sr), 220)]
        rep.check("停顿窗口内增益无回升（最大 g <= D+0.02）",
                  max(in_pause) <= D + 0.02, f"max={max(in_pause):.4f}")

    elif kind == "resume_release":
        trigs = report["trigger_intervals"]
        rep.check("间隔超过保持时长：出现 2 个触发区间",
                  len(trigs) == 2, f"triggers={[(round(t['start_sec'],3), round(t['end_sec'],3)) for t in trigs]}")
        problems = check_continuity(auto)
        rep.check("所有增益段接点连续、样本边界对齐", not problems, "; ".join(problems))
        down_step = (1.0 - D) / (0.15 * sr)
        up_step = (1.0 - D) / (0.80 * sr)
        max_jump = 0.0
        prev = auto.gain_at(0)
        for n in range(1, auto.n):
            g = auto.gain_at(n)
            d = abs(g - prev)
            if d > max_jump:
                max_jump = d
            prev = g
        rep.check("单样本增益跳变不超过过渡斜率（无突变接点）",
                  max_jump <= max(down_step, up_step) + 1e-12,
                  f"max_jump={max_jump:.3e}, limit={max(down_step, up_step):.3e}")

        reversal = None
        segs = auto.segments
        for i in range(len(segs) - 1):
            a, b = segs[i], segs[i + 1]
            if a.kind == "release-ramp" and b.kind == "duck-ramp":
                if D + 0.05 < b.g0 < 0.98:
                    reversal = (a, b)
                    break
        rep.check("存在「回升途中被重新压低」的反向接点，且下降段从实际音量起步",
                  reversal is not None,
                  "" if reversal is None else
                  f"up->end g={reversal[0].g1:.4f}; down->start g={reversal[1].g0:.4f} "
                  f"at t={reversal[1].n0 / sr:.3f}s")
        if reversal:
            a, b = reversal
            rep.check("反向接点两侧增益严格相等（无跳变）",
                      abs(a.g1 - b.g0) < 1e-12 and a.n1 == b.n0,
                      f"{a.g1!r} vs {b.g0!r}")
        g_after = auto.gain_at(int(3.60 * sr))
        rep.check("第二段说话后增益重新压到目标 (t=3.6s g ≈ D)",
                  abs(g_after - D) < 1e-5, f"g(3.6)={g_after:.4f}")
        # 导出的报告事件与内存曲线一致
        events = json.load(open(report["outputs"]["report_json"], encoding="utf-8"))["gain_events"]
        chain_ok = all(abs(events[i]["end_gain"] - events[i + 1]["start_gain"]) < 1e-9
                       for i in range(len(events) - 1))
        rep.check("report.json 增益事件链同样连续", chain_ok, f"{len(events)} events")

    elif kind == "protected_cross":
        merged = report["options"]["protect_merged_sec"]
        rep.check("重叠+相邻区间合并为 [[2.95,3.90],[4.65,5.15]]",
                  len(merged) == 2
                  and abs(merged[0][0] - 2.95) < 1e-6 and abs(merged[0][1] - 3.90) < 1e-6
                  and abs(merged[1][0] - 4.65) < 1e-6 and abs(merged[1][1] - 5.15) < 1e-6,
                  json.dumps(merged))
        interior = {t: auto.gain_at(int(round(t * sr))) for t in (3.20, 3.50, 3.80, 4.80, 5.00)}
        rep.check("免压低区间内部增益恒为 1（提示音原样）",
                  all(abs(g - 1.0) < 1e-12 for g in interior.values()),
                  " ".join(f"{t}:{g:.6f}" for t, g in interior.items()))
        prot_events = [e for e in report["gain_events"] if e["kind"] == "protected"]
        aligned = any(abs(e["start_sec"] - 2.95) < 2e-5 and abs(e["end_sec"] - 3.90) < 2e-5
                      for e in prot_events) and \
                  any(abs(e["start_sec"] - 4.65) < 2e-5 and abs(e["end_sec"] - 5.15) < 2e-5
                      for e in prot_events)
        rep.check("导出的 protected 增益段与标注区间两端精确对齐", aligned,
                  json.dumps([(e["start_sec"], e["end_sec"]) for e in prot_events]))
        g_at_b = auto.gain_at(int(round(3.90 * sr)))
        g_at_end_ramp = auto.gain_at(int(round(4.10 * sr)))
        rep.check("免压低结束瞬间 g=1，随后按压低过渡平滑下降到 D",
                  abs(g_at_b - 1.0) < 1e-12 and abs(g_at_end_ramp - D) < 1e-5,
                  f"g(3.90)={g_at_b:.6f}, g(4.10)={g_at_end_ramp:.4f}")
        # 仅底声导出在免压低区间内应与原始底声逐样本一致（g=1 往返）
        amb_in = read_wav(os.path.join(SAMPLES, "ambient.wav"))
        amb_out = read_wav(report["outputs"]["ambient"])
        max_diff = 0.0
        for a_s, b_s in ((int(round(2.95 * sr)), int(round(3.90 * sr))),
                         (int(round(4.65 * sr)), int(round(5.15 * sr)))):
            for c in range(2):
                for nn in range(a_s, b_s):
                    d = abs(amb_in.channels[c][nn] - amb_out.channels[c][nn])
                    if d > max_diff:
                        max_diff = d
        rep.check("ambient-only 导出在免压低区间与输入底声逐样本一致",
                  max_diff < 1e-12, f"max_diff={max_diff:.3e}")

    elif kind == "clip":
        clip = report["clipping"]
        rep.check("摘要给出超限采样数量 (>0)",
                  clip["affected_channel_samples"] > 0 and clip["affected_frames"] > 0,
                  f"samples={clip['affected_channel_samples']} frames={clip['affected_frames']} "
                  f"peak={clip['mix_peak_linear']:.3f}")
        _sr, nch, raw = read_int16_samples(report["outputs"]["mix"])
        values = list(raw)
        in_range = all(-32768 <= v <= 32767 for v in values)
        pos_rail = sum(1 for v in values if v == 32767)
        neg_rail = sum(1 for v in values if v == -32768)
        rep.check("输出为合法 int16 且出现饱和轨（无整数回绕）",
                  in_range and pos_rail + neg_rail > 0,
                  f"n={len(values)}, +32767={pos_rail}, -32768={neg_rail}, "
                  f"min={min(values)}, max={max(values)}")
        rep.check("双向超限都饱和到轨（+32767 / -32768），未发生回绕",
                  pos_rail > 0 and neg_rail > 0
                  and clip["affected_channel_samples"] > 50,
                  f"pos={pos_rail}, neg={neg_rail}, clipped={clip['affected_channel_samples']}")

    return rep


CASES = [
    {
        "name": "neg_offset",
        "dialogue": "dialogue_neg.wav",
        "offset": -0.9,
        "protect": [],
        "opts": dict(dialogue_offset_sec=-0.9, enter_confirm_sec=0.10,
                     hold_sec=0.40, duck_time_sec=0.20, release_time_sec=0.50,
                     duck_db=-12.0),
    },
    {
        "name": "short_pause",
        "dialogue": "dialogue_pause.wav",
        "offset": 0.0,
        "protect": [],
        "opts": dict(dialogue_offset_sec=0.0, enter_confirm_sec=0.10,
                     hold_sec=0.40, duck_time_sec=0.20, release_time_sec=0.50,
                     duck_db=-12.0),
    },
    {
        "name": "resume_release",
        "dialogue": "dialogue_resume.wav",
        "offset": 0.0,
        "protect": [],
        "opts": dict(dialogue_offset_sec=0.0, enter_confirm_sec=0.08,
                     hold_sec=0.30, duck_time_sec=0.15, release_time_sec=0.80,
                     duck_db=-12.0),
    },
    {
        "name": "protected_cross",
        "dialogue": "dialogue_cross.wav",
        "offset": 0.0,
        "protect": [(2.95, 3.40), (3.35, 3.90), (4.65, 4.85), (4.85, 5.15)],
        "opts": dict(dialogue_offset_sec=0.0, enter_confirm_sec=0.10,
                     hold_sec=0.40, duck_time_sec=0.20, release_time_sec=0.50,
                     duck_db=-12.0),
    },
    {
        "name": "clip",
        "dialogue": "dialogue_hot.wav",
        "offset": 0.0,
        "protect": [],
        "opts": dict(dialogue_offset_sec=0.0, enter_confirm_sec=0.10,
                     hold_sec=0.35, duck_time_sec=0.20, release_time_sec=0.60,
                     duck_db=-12.0),
    },
]


def main() -> int:
    print("== 1/2 生成小样 ==")
    make_samples.main()

    print("\n== 2/2 运行用例核对 ==")
    all_ok = True
    summary = {}
    for case in CASES:
        print(f"\n---- 用例 {case['name']} ({case['dialogue']}) ----")
        try:
            rep = run_case(case)
        except Exception as exc:  # noqa: BLE001
            print(f"  ✗ 用例执行异常: {type(exc).__name__}: {exc}")
            all_ok = False
            summary[case["name"]] = {"error": str(exc)}
            continue
        case_ok = True
        for label, ok, detail in rep.results:
            mark = "✓" if ok else "✗"
            print(f"  {mark} {label}" + (f"  [{detail}]" if detail and not ok else ""))
            if not ok:
                case_ok = False
        all_ok = all_ok and case_ok
        summary[case["name"]] = {
            "ok": case_ok,
            "checks": [{"label": l, "ok": ok, "detail": d} for l, ok, d in rep.results],
            "review": os.path.join(OUT_ROOT, case["name"], "review.html"),
        }
        print(f"  -> 试听核对页面: {summary[case['name']]['review']}")

    with open(os.path.join(OUT_ROOT, "verify_result.json"), "w", encoding="utf-8") as fh:
        json.dump(summary, fh, ensure_ascii=False, indent=2)

    print("\n" + ("=" * 60))
    if all_ok:
        print("全部核对通过 ✓  产物在 samples/out/<case>/，浏览器打开 review.html 试听。")
    else:
        print("存在失败的核对项 ✗  详见上方输出与 samples/out/verify_result.json")
    return 0 if all_ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
