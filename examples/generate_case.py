#!/usr/bin/env python3
"""生成 replaymerge 三来源对照小案例。

用法:
    python3 examples/generate_case.py [案例目录]

默认生成到 examples/case/ (sources/ 三个 MP4 + manifest.json)。
之后按 examples/README.md 运行 check / merge 对照导出。
"""

from __future__ import annotations

import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from replaymerge.demo_case import generate_case  # noqa: E402


def main() -> int:
    out_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else REPO_ROOT / "examples" / "case"
    info = generate_case(out_dir)
    print(f"案例已生成: {info['dir']}")
    for key, value in info["files"].items():
        print(f"  {key}: {value}")
    print("\n下一步:")
    print(f"  python3 -m replaymerge check {info['manifest']}")
    print(f"  python3 -m replaymerge merge {info['manifest']} "
          f"-o {Path(info['dir']) / 'out' / 'replay_black.mp4'} --gap-mode black")
    print(f"  python3 -m replaymerge merge {info['manifest']} "
          f"-o {Path(info['dir']) / 'out' / 'replay_hold.mp4'} --gap-mode hold")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
