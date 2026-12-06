"""grainmeter —— 本地染色试片分粒计量工具（纯 Python 标准库）。"""

__version__ = "0.1.0"

from .engine import (  # noqa: F401
    EngineError,
    apply_add_seed,
    apply_merge,
    build_bundle,
    compare_runs,
    load_gray_and_mask,
    load_run_state,
)
from .seeds import load_seed_file, make_registry  # noqa: F401
from .samplegen import generate_samples  # noqa: F401
