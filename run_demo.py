#!/usr/bin/env python3
"""一键演示：生成测试图 → 分别以 A、B 为参考融合 → 跑全部断言。

用法：
    .venv/bin/python run_demo.py

产物（均不修改两张原图）：
    testdata/            合成测试图 test_A.png / test_B.png / truth.json
    output/ref_A/        以 A 为参考的成品、区域图、叠加图、JSON/HTML 报告
    output/ref_B/        以 B 为参考的同一套产物
"""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PY = sys.executable


def run(cmd: list[str]) -> None:
    print("$", " ".join(cmd))
    subprocess.run(cmd, cwd=ROOT, check=True)


def main() -> int:
    for d in (ROOT / "testdata", ROOT / "output"):
        if d.exists():
            shutil.rmtree(d)

    # 1) 合成测试图（亮暗阶梯 + 换位彩块 + 双图高光/暗部缺失区）
    run([PY, "-m", "exposure_fusion.fuse_cli", "--make-test-images", "testdata"])

    common = [
        PY, "-m", "exposure_fusion.fuse_cli",
        "--a", "testdata/test_A.png",
        "--b", "testdata/test_B.png",
        "--exposure-a", "1.0",
        "--exposure-b", "0.25",
    ]
    # 2) 两个参考方向各融合一次
    run(common + ["--reference", "A", "--out-dir", "output/ref_A"])
    run(common + ["--reference", "B", "--out-dir", "output/ref_B"])

    # 3) 需求逐条断言
    run([PY, "-m", "unittest", "tests.test_fusion", "-v"])

    print(
        "\n完成。请打开 output/ref_A/ 与 output/ref_B/ 对照：\n"
        "  fused.png    融合成品\n"
        "  regions.png  区域图（洋红=移动区，红=无可靠高光，蓝=无可靠暗部）\n"
        "  overlay.png  区域叠加在参考图上的审阅图\n"
        "  report.html / report.json  按区域列出位置与所用源图\n"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
