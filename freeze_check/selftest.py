"""端到端自测：生成测试视频 → 扫描 → 对照预期断言。

通过返回 True，任一预期不符返回 False 并打印差异，供值班同事自查环境。
"""

from __future__ import annotations

import json
import os

from .config import IgnoreWindow, ScanConfig
from .detector import scan_video
from .pipeline import make_contact_sheets, write_json_report
from .report import write_csv_report, write_html_report


def _has_candidate(cands, t: float, tol: float = 0.35):
    return any(abs(c.start_time - t) <= tol for c in cands)


def _check(name: str, ok: bool, detail: str, failures: list[str]) -> None:
    mark = "PASS" if ok else "FAIL"
    print(f"  [{mark}] {name} — {detail}")
    if not ok:
        failures.append(f"{name}: {detail}")


def run_selftest(paths: dict[str, str], workdir: str) -> bool:
    failures: list[str] = []
    results = {}

    # 1) 带噪声的静止段：默认容忍值下应在 ~1.0s 处检出 1 段
    r = scan_video(paths["01_noisy_freeze"], ScanConfig(min_duration=0.5))
    results["01"] = r
    _check(
        "噪声静止段被检出",
        len(r.candidates) == 1 and _has_candidate(r.candidates, 1.0, 0.25),
        f"候选数={len(r.candidates)}，起点="
        f"{[round(c.start_time, 2) for c in r.candidates]}",
        failures,
    )
    if r.candidates:
        c = r.candidates[0]
        _check("噪声静止段帧数约 20", 18 <= c.frame_count <= 22,
               f"frame_count={c.frame_count}", failures)

    # 2) 低速横移：不能整段误报为静止
    r = scan_video(paths["02_slow_pan"], ScanConfig(min_duration=0.5))
    results["02"] = r
    long_runs = [c for c in r.candidates if c.duration >= 1.0]
    _check("低速横移未被整段判静止", not long_runs,
           f"候选={[(round(c.start_time, 2), round(c.duration, 2))
                    for c in r.candidates]}", failures)

    # 3) ROI 外角标变化：全画面检查时角标每帧闪烁 → 无静止段；
    #    限定中间 ROI 后，角标不参与判定，ROI 内全程静止 → 检出整段
    cfg_roi = ScanConfig(region=(0.2, 0.2, 0.8, 0.8))
    r_roi = scan_video(paths["03_outside_roi"], cfg_roi)
    results["03"] = r_roi
    roi_ok = (
        len(r_roi.candidates) == 1
        and r_roi.candidates[0].at_file_start
        and r_roi.candidates[0].at_file_end
        and r_roi.candidates[0].frame_count == 30
    )
    _check("ROI 外角标变化不干扰区域内判定", roi_ok,
           f"候选数={len(r_roi.candidates)}，"
           f"帧数={[c.frame_count for c in r_roi.candidates]}", failures)
    # 对照：全画面检查时角标变化每帧都在动，同样不该有静止段
    r_full = scan_video(paths["03_outside_roi"], ScanConfig())
    _check("同片全画面检查无静止段", len(r_full.candidates) == 0,
           f"候选数={len(r_full.candidates)}", failures)

    # 4) VFR：应被识别为可变帧率，且卡顿时长按真实显示时间 ~1.6s。
    #    测试素材已关闭场景切换 I 帧，冻结段内只剩接近 0 的 P 帧级差异
    r = scan_video(paths["04_vfr_durations"], ScanConfig(min_duration=0.5))
    results["04"] = r
    _check("VFR 被正确识别", r.is_vfr, f"is_vfr={r.is_vfr}", failures)
    vfr_freeze = [c for c in r.candidates if c.duration >= 1.0]
    _check(
        "VFR 卡顿按真实时长检出(≈1.6s)",
        len(vfr_freeze) == 1 and abs(vfr_freeze[0].duration - 1.6) <= 0.35,
        f"候选={[(round(c.start_time, 2), round(c.duration, 2))
                 for c in r.candidates]}",
        failures,
    )

    # 5) 首尾边界：两个候选，分别带文件开头/结尾标记
    r = scan_video(paths["05_edge_segments"], ScanConfig(min_duration=0.5))
    results["05"] = r
    starts = [c for c in r.candidates if c.at_file_start]
    ends = [c for c in r.candidates if c.at_file_end]
    _check("检出始于第一帧的静止段", len(starts) == 1 and starts[0].start_time == 0.0,
           f"候选数={len(r.candidates)}", failures)
    _check("检出止于最后一帧的静止段", len(ends) == 1,
           f"at_file_end 数量={len(ends)}", failures)

    # 6) 忽略时段切断：把 01 静止段的中间 0.4s 放进忽略窗口，
    #    前后两段必须成为两个独立短段，不能凑成一次卡顿。
    #    容忍值 4.0 以容纳该测试片静止段里的压缩噪声
    cfg_ignore = ScanConfig(
        min_duration=0.3,
        tolerance=4.0,
        ignore_windows=[IgnoreWindow(1.7, 2.1, "自测忽略窗口")],
    )
    r = scan_video(paths["01_noisy_freeze"], cfg_ignore)
    results["06"] = r
    split = [c for c in r.candidates if c.ignore_split]
    _check("忽略时段切断候选且不合并", len(split) >= 2
           and all(c.end_time <= 1.71 or c.start_time >= 2.09 for c in split),
           f"切断段={[(round(c.start_time, 2), round(c.end_time, 2))
                      for c in split]}", failures)

    # 7) 损坏文件：扫描返回错误而不是抛异常，其他文件照常处理
    broken = os.path.join(workdir, "videos", "06_broken.mp4")
    with open(broken, "wb") as fh:
        fh.write(b"this is not a real mp4 file" * 8)
    r_broken = scan_video(broken, ScanConfig())
    results["07"] = r_broken
    _check("损坏文件被标记失败且不中断", bool(r_broken.error),
           f"error={r_broken.error!r}", failures)

    # 8) 核对图：01 生成一张三联图，文件存在且是非空 PNG
    sheet_dir = os.path.join(workdir, "contact_sheets")
    r01 = results["01"]
    n = make_contact_sheets(r01, ScanConfig(min_duration=0.5), sheet_dir)
    sheet_ok = (
        n == 1
        and r01.candidates[0].contact_sheet is not None
        and os.path.getsize(os.path.join(workdir, r01.candidates[0].contact_sheet)) > 1000
    )
    _check("三联核对图生成成功", sheet_ok,
           f"生成 {n} 张，路径={r01.candidates[0].contact_sheet if r01.candidates else None}",
           failures)

    # 9) 报告三件套可写出且 JSON 可解析、含失败文件
    all_results = list(results.values())
    write_json_report(all_results, ScanConfig(),
                      os.path.join(workdir, "report.json"))
    write_csv_report(all_results, os.path.join(workdir, "report.csv"))
    write_html_report(all_results, ScanConfig(), "selftest",
                      os.path.join(workdir, "report.html"))
    with open(os.path.join(workdir, "report.json"), encoding="utf-8") as fh:
        payload = json.load(fh)
    failed_in_report = [v for v in payload["videos"] if v["error"]]
    _check("JSON 报告包含失败文件", len(failed_in_report) == 1
           and "06_broken" in failed_in_report[0]["file"],
           f"失败条目={[v['file'] for v in failed_in_report]}", failures)

    print("\n" + ("全部自测通过 ✅" if not failures
                  else f"自测失败 {len(failures)} 项：\n" + "\n".join(failures)))
    return not failures
