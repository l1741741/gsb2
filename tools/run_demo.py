#!/usr/bin/env python3
"""端到端演示: 生成帧编号测试片 -> 两条速度曲线计划 -> 接触表 -> 取帧校验。

在仓库根目录运行:
    python3 tools/run_demo.py            # 产物在 work/demo/
    bash tools/demo.sh                   # 同上并附带单元/集成测试

所有外部依赖只有本机 ffmpeg/ffprobe 与 Python 标准库。
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORK = ROOT / "work" / "demo"
FIX = WORK / "fixture"
CFR_OUT = WORK / "cfr_out"
VFR_OUT = WORK / "vfr_out"


def run(title: str, cmd: list[str]) -> None:
    print(f"\n{'=' * 72}\n{title}\n$ {' '.join(str(c) for c in cmd)}\n{'=' * 72}",
          flush=True)
    env = os.environ.copy()
    env["PYTHONPATH"] = str(ROOT) + os.pathsep + env.get("PYTHONPATH", "")
    proc = subprocess.run(cmd, cwd=str(ROOT), env=env)
    if proc.returncode != 0:
        raise SystemExit(f"步骤失败 (exit {proc.returncode}): {title}")


def main() -> int:
    if shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None:
        raise SystemExit("需要本机 ffmpeg 与 ffprobe (brew install ffmpeg)")
    if WORK.exists():
        shutil.rmtree(WORK)
    WORK.mkdir(parents=True)

    py = sys.executable
    run("步骤 1/5 生成带帧编号的测试原片 (CFR H.264 + VFR lossless + 母版)",
        [py, "-m", "contact_sheet", "fixture", "--outdir", str(FIX)])

    run("步骤 2/5 CFR 演示曲线: 停格/倒放/回访/断点/越界 -> 接触表 + 核对视频",
        [py, "-m", "contact_sheet", "generate",
         "--plan", "examples/plan_demo.json",
         "--source", str(FIX / "numbered_cfr.mp4"),
         "--outdir", str(CFR_OUT),
         "--check-video"])

    run("步骤 3/5 VFR 演示曲线 (30/15/10fps) -> 接触表",
        [py, "-m", "contact_sheet", "generate",
         "--plan", "examples/plan_vfr.json",
         "--source", str(FIX / "numbered_vfr.mkv"),
         "--outdir", str(VFR_OUT)])

    run("步骤 4/5 VFR 逐像素校验: 抽出帧 vs 渲染母版 (证明跨 VFR/停格/倒放取帧正确)",
        [py, "-m", "contact_sheet", "verify",
         "--outdir", str(VFR_OUT),
         "--masters", str(FIX / "masters"),
         "--check", "exact"])

    run("步骤 5/5 CFR 烧录帧号 OCR + 条码校验 (H.264 有损片)",
        [py, "-m", "contact_sheet", "verify",
         "--outdir", str(CFR_OUT),
         "--layout", str(FIX / "layout.json"),
         "--check", "glyph"])

    print("\n" + "=" * 72)
    print("演示全部通过。主要产物:")
    for p in [CFR_OUT / "contact_sheet_01.png",
              CFR_OUT / "contact_sheet_02.png",
              CFR_OUT / "contact_sheet_03.png",
              CFR_OUT / "duplicates_sheet.png",
              CFR_OUT / "report.md",
              CFR_OUT / "mapping.csv",
              CFR_OUT / "verification" / "verify_report.md",
              CFR_OUT / "verification" / "mapping_check.mp4",
              VFR_OUT / "contact_sheet_01.png",
              VFR_OUT / "report.md",
              VFR_OUT / "verification" / "verify_report.md",
              FIX / "numbered_cfr.mp4",
              FIX / "numbered_vfr.mkv"]:
        print(f"  {'OK ' if p.exists() else 'MISS'} {p.relative_to(ROOT) if p.exists() else p}")
    print("=" * 72)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
