"""端到端测试: 运行完整自检场景矩阵(生成标识音夹具 + 真实 ffmpeg 构建)。"""

import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT))

from audio_delivery.selftest import run_selftest  # noqa: E402


class DeliveryE2ETest(unittest.TestCase):
    def test_full_delivery_matrix_with_id_tones(self) -> None:
        workdir = Path(tempfile.mkdtemp(prefix="audio-delivery-e2e-"))
        report = run_selftest(workdir)
        failed = [c for c in report.checks if not c.ok]
        for c in report.checks:
            status = "PASS" if c.ok else "FAIL"
            print(f"[{status}] {c.name}")
            if not c.ok:
                print(c.detail)
        print(f"\n工作目录(可复查产物): {workdir}")
        self.assertTrue(
            report.ok,
            msg="以下自检场景未通过:\n"
            + "\n".join(f"- {c.name}: {c.detail[-800:]}" for c in failed),
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
