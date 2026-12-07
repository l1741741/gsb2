#!/usr/bin/env python3
"""haptic_track 便捷入口：

    python3 run_haptic_track.py demo --outdir haptic_demo_output
    python3 run_haptic_track.py generate --audio a.wav --markers m.csv --outdir out

等价于在仓库根目录执行 `python3 -m haptic_track ...`；
直接用脚本绝对路径调用时，本文件所在目录会自动加入 sys.path。
"""

from haptic_track.cli import main

if __name__ == "__main__":
    raise SystemExit(main())
