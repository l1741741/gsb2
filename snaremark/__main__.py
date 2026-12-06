import sys

try:
    import numpy  # noqa: F401
except ImportError:
    sys.stderr.write(
        "缺少依赖 numpy。请先安装：\n"
        "  python3 -m pip install numpy\n"
        "或使用项目虚拟环境：\n"
        "  uv venv .venv && uv pip install -r requirements.txt\n"
    )
    raise SystemExit(1)

from .cli import main

if __name__ == "__main__":
    raise SystemExit(main())
