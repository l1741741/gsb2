"""支持 ``python3 -m pcmcache pack|unpack ...`` 的模块入口。"""

from __future__ import annotations

import sys

from .cli import pack_main, unpack_main

USAGE = """\
pcmcache —— 16 位 PCM WAV 的分块无损缓存工具（PCMC v1）

用法:
  python3 -m pcmcache pack INPUT.wav OUT.pcmc [--block-frames N] [--json]
  python3 -m pcmcache unpack CACHE.pcmc [OUT.wav] [--start S] [--end E] [--json]
  python3 -m pcmcache unpack CACHE.pcmc --verify [--json]
  python3 -m pcmcache unpack CACHE.pcmc --inspect [--json]

也可直接使用仓库根目录的一对命令: pcm_pack.py / pcm_unpack.py；
自检与素材生成: python3 selftest.py [工作目录]
"""


def main() -> int:
    if len(sys.argv) < 2 or sys.argv[1] in ("-h", "--help", "help"):
        print(USAGE)
        return 0 if len(sys.argv) >= 2 and sys.argv[1] in ("-h", "--help", "help") else 2
    command = sys.argv[1]
    rest = sys.argv[2:]
    if command == "pack":
        return pack_main(rest)
    if command == "unpack":
        return unpack_main(rest)
    print(f"未知子命令: {command}（应为 pack 或 unpack）", file=sys.stderr)
    print(USAGE, file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
