#!/usr/bin/env python3
"""End-to-end verification for aspect_audit (task requirement #5).

1. Regenerates the self-produced small videos via tools/make_fixtures.py
   (constant borders / in-film switch / all-black window / rotation / SAR).
2. Runs ``python3 -m aspect_audit inspect`` on every pair with its windows.json.
3. Asserts the ground-truth outcomes: verdicts, measured bounds/aspects,
   switch timing, confirmed differences, and valid side-by-side screenshots.

Exits non-zero if any check fails.  All generated artifacts stay under build/.
"""
from __future__ import annotations

import json
import struct
import subprocess
import sys
import zlib
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / "tools"))

import make_fixtures  # noqa: E402

BUILD = REPO / "build"
FIX = BUILD / "fixtures"
REPORTS = BUILD / "reports"

failures: list[str] = []
checks_run = 0


def check(cond: bool, label: str, detail: str = "") -> None:
    global checks_run
    checks_run += 1
    mark = "PASS" if cond else "FAIL"
    print(f"  [{mark}] {label}" + (f" -- {detail}" if detail and not cond else ""))
    if not cond:
        failures.append(f"{label} {detail}")


def png_dimensions(path: Path) -> tuple[int, int] | None:
    try:
        data = path.read_bytes()
        if data[:8] != b"\x89PNG\r\n\x1a\n":
            return None
        pos = 8
        while pos + 8 <= len(data):
            length = struct.unpack(">I", data[pos:pos + 4])[0]
            kind = data[pos + 4:pos + 8]
            if kind == b"IHDR":
                w, h = struct.unpack(">II", data[pos + 8:pos + 16])
                return w, h
            pos += 12 + length
    except OSError:
        return None
    return None


def run_pair(pair_id: str, master: str, deliver: str) -> dict:
    out_dir = REPORTS / pair_id
    cmd = [sys.executable, "-m", "aspect_audit", "inspect",
           "--master", str(FIX / pair_id / master),
           "--deliverable", str(FIX / pair_id / deliver),
           "--windows", str(FIX / pair_id / "windows.json"),
           "--out", str(out_dir),
           "--sample-fps", "4", "--analysis-width", "384"]
    proc = subprocess.run(cmd, cwd=REPO, capture_output=True, text=True, timeout=600,
                          env={**__import__("os").environ, "PYTHONPATH": str(REPO)})
    if proc.returncode != 0:
        print(proc.stdout[-2000:])
        print(proc.stderr[-2000:])
        raise SystemExit(f"CLI run failed for {pair_id} (rc={proc.returncode})")
    report = json.loads((out_dir / "report.json").read_text(encoding="utf-8"))
    check((out_dir / "report.md").is_file(), f"{pair_id}: report.md 生成")
    check("ffmpeg" in report["meta"].get("ffmpeg", ""), f"{pair_id}: 记录 ffmpeg 版本")
    return report


def get_window(report: dict, wid: str) -> dict:
    return next(w for w in report["windows"] if w["id"] == wid)


def dom_seg(analysis: dict) -> dict | None:
    dom = next((s for s in analysis["segments"] if s["id"] == analysis.get("dominant_segment")), None)
    if dom is None and analysis["segments"]:
        dom = max(analysis["segments"], key=lambda s: s["duration_sec"])
    return dom


def findings(report: dict, ftype: str) -> list[dict]:
    return [f for f in report["findings"] if f["type"] == ftype]


def check_screenshot(report: dict, f: dict, pair_id: str) -> None:
    rel = f.get("screenshot")
    check(bool(rel), f"{pair_id}: 差异 {f.get('id')} 有截图路径",
          f"error={f.get('screenshot_error')}")
    if not rel:
        return
    shot = REPORTS / pair_id / rel
    check(shot.is_file(), f"{pair_id}: 截图文件存在 {rel}")
    dims = png_dimensions(shot) if shot.is_file() else None
    check(dims is not None and dims[0] >= 1000 and dims[1] >= 300,
          f"{pair_id}: 截图为有效并排 PNG (dims={dims})")
    check(shot.stat().st_size > 15_000 if shot.is_file() else False,
          f"{pair_id}: 截图体积合理 ({shot.stat().st_size if shot.exists() else 0} bytes)")
    md = (REPORTS / pair_id / "report.md").read_text(encoding="utf-8")
    check(rel in md, f"{pair_id}: report.md 引用截图 {rel}")


# ---------------------------------------------------------------------------
# Per-pair ground-truth assertions
# ---------------------------------------------------------------------------
def verify_const() -> None:
    print("\n== const: 恒定边框 + 黑场/淡入/条上文字（母版 640x360 vs 交付 480x270） ==")
    r = run_pair("const", "master.mp4", "deliver.mp4")
    wm = get_window(r, "w_main")
    for side in ("master", "deliverable"):
        seg = dom_seg(wm[side])
        check(seg is not None and 2.27 < seg["aspect"] < 2.44,
              f"const w_main {side} 画幅≈2.35", f"aspect={seg and seg['aspect']}")
        b = seg["bounds"]
        check(0.09 < b[1] < 0.16 and 0.84 < b[3] < 0.92,
              f"const w_main {side} 上下边≈0.122/0.878（未被黑边文字带偏）", f"bounds={b}")
    pair = wm["comparison"]["pairs"][0]
    check(wm["comparison"]["verdict"] == "match", "const w_main 结论 match",
          wm["comparison"]["verdict"])
    check(pair["metrics"]["rect_iou"] >= 0.98, "const w_main 两版边界 IoU≥0.98",
          str(pair["metrics"]))

    wo = get_window(r, "w_open")
    black_dur = sum(g["duration_sec"] for g in wo["master"]["gaps"] if g["kind"] == "black")
    check(black_dur >= 0.5, "const w_open 检出片头全黑段≥0.5s", f"black={black_dur:.2f}")
    seg = dom_seg(wo["master"])
    check(seg is not None and 2.27 < seg["aspect"] < 2.44,
          "const w_open 淡入后仍正确测出 2.35 边界", f"aspect={seg and seg['aspect']}")
    check(wo["comparison"]["verdict"] == "match", "const w_open 跨片一致",
          wo["comparison"]["verdict"])

    wt = get_window(r, "w_tail")
    check(wt["comparison"]["verdict"] == "match", "const w_tail 片尾淡出窗不误报差异",
          wt["comparison"]["verdict"])

    check(not findings(r, "cross_file_difference"), "const 全报告无确认跨片差异")
    check(r["screenshots"] == [], "const 不产生差异截图")


def verify_switch() -> None:
    print("\n== switch: 片中 16:9→2.35 切换；交付第二段被裁成满屏 16:9 ==")
    r = run_pair("switch", "master.mp4", "deliver.mp4")
    ws = get_window(r, "w_switch")
    m_aspects = [s["aspect"] for s in ws["master"]["segments"]]
    check(len(ws["master"]["segments"]) >= 2, "switch 母版 w_switch 分出≥2 个持续段",
          str(m_aspects))
    check(any(1.70 < a < 1.86 for a in m_aspects), "switch 母版含 16:9 段", str(m_aspects))
    check(any(2.27 < a < 2.44 for a in m_aspects), "switch 母版含 2.35 段", str(m_aspects))
    d_aspects = [s["aspect"] for s in ws["deliverable"]["segments"]]
    check(all(1.70 < a < 1.86 for a in d_aspects),
          "switch 交付版全窗保持满屏 16:9（裁切后无黑边）", str(d_aspects))

    sw = findings(r, "internal_switch")
    check(len(sw) >= 1 and abs(sw[0]["changes"][0]["boundary_sec"] - 4.0) < 0.5,
          "switch 片内切换时间≈4.0s（±0.5）",
          str(sw[0]["changes"][0]["boundary_sec"] if sw else None))

    verdicts = [(p["master_segment"]["id"], p["verdict"], p["subtype"],
                 p["metrics"]["aspect_rel_delta"]) for p in ws["comparison"]["pairs"]]
    check(any(v == "match" for _, v, _, _ in verdicts),
          "switch w_switch 前 16:9 段配对为 match", str(verdicts))
    diff_pairs = [p for p in ws["comparison"]["pairs"] if p["verdict"] == "difference"]
    check(any(p["subtype"] == "aspect_change" and p["metrics"]["aspect_rel_delta"] > 0.15
              for p in diff_pairs),
          "switch w_switch 2.35 vs 16:9 判为 aspect_change（相对差>15%）", str(verdicts))
    check(ws["comparison"]["verdict"] == "difference", "switch w_switch 窗口结论 difference")

    wa = get_window(r, "w_a")
    check(wa["comparison"]["verdict"] == "match", "switch w_a 切换前窗一致",
          wa["comparison"]["verdict"])

    wb = get_window(r, "w_b")
    check(wb["comparison"]["verdict"] == "difference", "switch w_b 窗口结论 difference")
    p = wb["comparison"]["pairs"][0]
    check(2.27 < p["metrics"]["aspect_master"] < 2.44
          and 1.70 < p["metrics"]["aspect_deliverable"] < 1.86,
          "switch w_b 指标 2.35 vs 1.78", str(p["metrics"]))

    diffs = findings(r, "cross_file_difference")
    check(len(diffs) >= 2, "switch 产生≥2 条确认差异（w_switch 与 w_b）",
          f"{len(diffs)} 条")
    for f in diffs:
        check_screenshot(r, f, "switch")


def verify_black() -> None:
    print("\n== black: 全黑窗不得判画幅错误；正常窗对照一致 ==")
    r = run_pair("black", "master.mp4", "deliver.mp4")
    wb = get_window(r, "w_black")
    check(wb["comparison"]["verdict"] == "black", "black w_black 结论 black",
          wb["comparison"]["verdict"])
    check(wb["master"]["status"] == "no_picture"
          and wb["deliverable"]["status"] == "no_picture",
          "black w_black 两侧状态 no_picture")
    check(len(findings(r, "black_window")) >= 1, "black 报告含 black_window 发现")
    check(not findings(r, "cross_file_difference"), "black 全黑窗不产生画幅差异")

    wn = get_window(r, "w_normal")
    check(wn["comparison"]["verdict"] == "match", "black w_normal 正常窗 match",
          wn["comparison"]["verdict"])
    seg = dom_seg(wn["master"])
    check(seg is not None and 1.70 < seg["aspect"] < 1.86,
          "black w_normal 测出满屏 16:9", f"aspect={seg and seg['aspect']}")


def verify_display_rot() -> None:
    print("\n== display_rot: 90° 旋转元数据 vs 烘焙 transpose，显示坐标一致 ==")
    r = run_pair("display_rot", "master_rot.mp4", "rot_baked.mp4")
    mt = r["master"]["display_transform"]
    dt = r["deliverable"]["display_transform"]
    check(mt["rotation_deg"] == 90 and (mt["display_width"], mt["display_height"]) == (240, 320),
          "rot 母版探测到 90° 旋转与 240x320 显示坐标", str(mt))
    check(dt["rotation_deg"] == 0 and (dt["coded_width"], dt["coded_height"]) == (240, 320),
          "rot 交付版为烘焙旋转后的 240x320", str(dt))
    w = get_window(r, "w_rot")
    seg = dom_seg(w["master"])
    want = [0.25, 0.0625, 0.75, 0.9375]
    check(seg is not None and all(abs(a - b) < 0.04 for a, b in zip(seg["bounds"], want)),
          "rot 母版显示边界与手算映射一致", f"bounds={seg and seg['bounds']}")
    check(seg is not None and 0.40 < seg["aspect"] < 0.46,
          "rot 母版显示画幅≈0.4286（竖向 2.35:1）", f"aspect={seg and seg['aspect']}")
    dseg = dom_seg(w["deliverable"])
    check(dseg is not None and all(abs(a - b) < 0.04 for a, b in zip(dseg["bounds"], want)),
          "rot 交付版（烘焙旋转）边界一致", f"bounds={dseg and dseg['bounds']}")
    check(w["comparison"]["verdict"] == "match"
          and w["comparison"]["pairs"][0]["metrics"]["rect_iou"] >= 0.97,
          "rot 两版在显示坐标下 match（IoU≥0.97）",
          str(w["comparison"]["pairs"][0]["metrics"]))
    check(not findings(r, "cross_file_difference"), "rot 无跨片差异")


def verify_display_sar() -> None:
    print("\n== display_sar: SAR=16:15 校正到显示坐标后与方形像素版一致 ==")
    r = run_pair("display_sar", "sar_master.mp4", "sar_square.mp4")
    mt = r["master"]["display_transform"]
    check(mt["sample_aspect_ratio"] == "16:15"
          and (mt["display_width"], mt["display_height"]) == (768, 576),
          "sar 母版 SAR=16:15、显示 768x576", str(mt))
    w = get_window(r, "w_sar")
    seg = dom_seg(w["master"])
    check(seg is not None and 1.72 < seg["aspect"] < 1.84,
          "sar 母版校正后画幅≈16:9（1.778）", f"aspect={seg and seg['aspect']}")
    check(seg is not None and seg["aspect"] > 1.70,
          "sar 证明非方形像素已反映到画幅比（未校正的编码像素比仅 1.667）",
          f"aspect={seg and seg['aspect']}")
    want_b = [0.0, 0.125, 1.0, 0.875]
    check(seg is not None and all(abs(a - b) < 0.02 for a, b in zip(seg["bounds"], want_b)),
          "sar 母版归一化边界≈[0,.125,1,.875]", f"bounds={seg and seg['bounds']}")
    dseg = dom_seg(w["deliverable"])
    check(dseg is not None and 1.72 < dseg["aspect"] < 1.84,
          "sar 方形像素交付版画幅≈16:9", f"aspect={dseg and dseg['aspect']}")
    check(w["comparison"]["verdict"] == "match"
          and w["comparison"]["pairs"][0]["metrics"]["rect_iou"] >= 0.97,
          "sar 两版显示坐标 match（IoU≥0.97）",
          str(w["comparison"]["pairs"][0]["metrics"]))
    check(not findings(r, "cross_file_difference"), "sar 无跨片差异")


def main() -> int:
    print("== 重新生成自验证小视频（全部位于 build/fixtures，不触碰原素材） ==")
    make_fixtures.generate_all(FIX)
    verify_const()
    verify_switch()
    verify_black()
    verify_display_rot()
    verify_display_sar()

    print(f"\n== E2E 检查完成：{checks_run} 项，失败 {len(failures)} 项 ==")
    if failures:
        for f in failures:
            print(f"  FAILED: {f}")
        print("\n结果：FAIL")
        return 1
    print("结果：ALL E2E CHECKS PASSED ✅")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
