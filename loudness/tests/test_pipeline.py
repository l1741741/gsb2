#!/usr/bin/env python3
"""端到端验证：用生成的阶跃/尖峰/静音素材跑完整验收-调整-复测流程。

用法: python3 test_pipeline.py
退出码 0 表示全部断言通过。
"""

import json
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOL = HERE.parent / "loudness_qc.py"

FAILURES: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> None:
    mark = "PASS" if cond else "FAIL"
    print(f"  [{mark}] {name}" + (f"  ({detail})" if detail and not cond else ""))
    if not cond:
        FAILURES.append(f"{name}: {detail}")


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="loudness_test_"))
    print(f"工作目录: {tmp}")

    # 1. 生成素材
    subprocess.run([sys.executable, str(HERE / "make_fixtures.py"), str(tmp)],
                   check=True)

    # 2. 清单：共同峰值上限 -1 dBTP，各片目标不同
    manifest = {
        "peak_ceiling_dbtp": -1.0,
        "target_tolerance_lu": 0.5,
        "step_threshold_lu": 6.0,
        "clips": [
            {"id": "steady", "path": "steady.wav", "target_lufs": -23.0},
            {"id": "step", "path": "step.wav", "target_lufs": -23.0},
            {"id": "spike", "path": "spike.wav", "target_lufs": -14.0},
            {"id": "silence", "path": "silence.wav", "target_lufs": -23.0},
            {"id": "missing", "path": "no_such_file.wav", "target_lufs": -23.0},
        ],
    }
    (tmp / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")

    # 3. 跑工具（预期退出码 1：有不达标与无法测量）
    proc = subprocess.run(
        [sys.executable, str(TOOL), str(tmp / "manifest.json")],
        capture_output=True, text=True)
    print(proc.stdout)
    if proc.returncode not in (0, 1):
        print(proc.stderr, file=sys.stderr)
        check("工具正常运行", False, f"退出码 {proc.returncode}")
        return 1
    check("有不达标/无法测量时退出码为 1", proc.returncode == 1,
          f"实际 {proc.returncode}")

    report = json.loads((tmp / "loudness_report.json").read_text(encoding="utf-8"))
    clips = {c["clip_id"]: c for c in report["clips"]}

    # 4. 平稳片段：调整后达标，时长/声道保持
    c = clips["steady"]
    check("steady 调整后达标", c["status"] in ("达标", "调整后达标"), c["status"])
    if c["after"]:
        check("steady 时长保持",
              abs(c["after"]["duration_s"] - c["before"]["duration_s"]) <= 0.05,
              f"{c['before']['duration_s']} -> {c['after']['duration_s']}")
        check("steady 声道保持",
              c["after"]["channels"] == c["before"]["channels"])
        check("steady 复测接近目标",
              abs(c["after"]["integrated_lufs"] - (-23.0)) <= 0.5,
              f"I={c['after']['integrated_lufs']}")

    # 5. 阶跃片段：切点突变被检出且时间对得上原片 t=4.0s
    c = clips["step"]
    evs = c["events_before"]
    check("step 检出切点突变", len(evs) >= 1, f"events={evs}")
    if evs:
        e = min(evs, key=lambda e: abs(e["time_s"] - 4.0))
        check("step 突变时间定位在 4.0s 附近", abs(e["time_s"] - 4.0) <= 0.6,
              f"t={e['time_s']}")
        check("step 突变方向与幅度正确",
              e["kind"] == "step_up" and e["delta_lu"] >= 12,
              f"{e['kind']} {e['delta_lu']}LU")
    check("step 调整后达标", c["status"] in ("达标", "调整后达标"), c["status"])

    # 6. 尖峰片段：目标与峰值上限冲突 -> 不达标并说明差多少，不标成功
    c = clips["spike"]
    check("spike 标为不达标", c["status"] == "不达标", c["status"])
    check("spike 给出差距", c["shortfall_lu"] is not None,
          f"shortfall={c['shortfall_lu']}")
    check("spike 增益被峰值上限压住",
          c["gain_db"] is not None and c["gain_db"] < -14.0 - c["before"]["integrated_lufs"] + 0.01,
          f"gain={c['gain_db']}")
    if c["after"]:
        check("spike 输出峰值不超上限",
              c["after"]["true_peak_dbtp"] <= -1.0 + 0.05,
              f"TP={c['after']['true_peak_dbtp']}")
    check("spike 分声道峰值暴露单侧过热",
          any("单侧" in w or "声道峰值相差" in w for w in c["warnings"]),
          f"warnings={c['warnings']}")
    peaks = c["before"]["channel_peaks_db"]
    check("spike 左右声道峰值差异可辨",
          len(peaks) == 2 and abs(peaks[0] - peaks[1]) > 6,
          f"peaks={peaks}")

    # 7. 静音片段：识别为无声素材，不做增益
    c = clips["silence"]
    check("silence 识别为无声素材", c["status"] == "无声素材", c["status"])
    check("silence 不产出调整文件", c["output_path"] is None)

    # 8. 缺失文件：无法测量，与无声区分开
    c = clips["missing"]
    check("missing 标为无法测量", c["status"] == "无法测量", c["status"])
    check("missing 给出原因", bool(c["reason"]), c["reason"])

    # 9. 调整产物确实生成且可复测
    for cid in ("steady", "step", "spike"):
        out = tmp / "adjusted" / f"{cid}.adjusted.wav"
        check(f"{cid} 可试听输出存在", out.is_file(), str(out))

    print()
    if FAILURES:
        print(f"{len(FAILURES)} 项失败:")
        for f in FAILURES:
            print(f"  - {f}")
        return 1
    print("全部断言通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
