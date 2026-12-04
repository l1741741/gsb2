#!/usr/bin/env python3
"""生成仓库自带的小型测试样本到 ``samples/``。

用法：

    python3 scripts/make_samples.py [输出目录]

默认输出到仓库根的 ``samples/``。样本由 ``wavcut.samplegen`` 确定性生成，
重复运行得到逐字节相同的文件，可用于 ``python3 -m unittest`` 与
``python3 scripts/verify.py`` 的验证。
"""

from __future__ import annotations

import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT))

from wavcut.samplegen import generate_standard_fixtures  # noqa: E402


def main() -> int:
    out_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else REPO_ROOT / "samples"
    paths = generate_standard_fixtures(out_dir)
    print(f"已生成 {len(paths)} 个样本到 {out_dir}:")
    for p in paths:
        print(f"  {p.relative_to(REPO_ROOT) if p.is_relative_to(REPO_ROOT) else p}  "
              f"({p.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
