#!/usr/bin/env python3
"""重建 lutproof 自带资产（4 张 LUT、8/16 位边界色卡+manifest、程序样图）。

用法: python3 scripts/make_fixtures.py [输出目录]   # 默认仓库 assets/
所有内容由 lutproof.fixtures 确定性生成，无随机数。
"""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from lutproof.fixtures import write_assets  # noqa: E402


def main() -> int:
    target = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "assets"
    paths = write_assets(target)
    print(f"已重建资产到 {target}：")
    for key, path in sorted(paths.items()):
        print(f"  {key:16s} {path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
