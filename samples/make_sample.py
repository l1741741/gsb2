"""Build the sample pair and a trial report under the repository root."""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT.parent))

from showthrough.sample import write_sample  # noqa: E402
from showthrough.pipeline import run  # noqa: E402


def main():
    sample_dir = ROOT
    out_dir = ROOT / "trial"
    write_sample(sample_dir)
    report = run(
        sample_dir / "front.png",
        sample_dir / "back.png",
        "horizontal",
        sample_dir / "controls.json",
        sample_dir / "annotations.json",
        out_dir,
    )
    print(json.dumps({
        "cleaned": report["outputs"]["cleaned"],
        "changes": report["outputs"]["changes"],
        "uncertain": report["outputs"]["uncertain"],
        "overlap": report["outputs"]["overlap"],
        "report": report["outputs"]["report"],
        "calibrate_before_mean":
            round(report["calibrate_compare"]["calibrate_before"]["mean"], 2),
        "calibrate_after_mean":
            round(report["calibrate_compare"]["calibrate_after"]["mean"], 2),
        "counts": report["counts"],
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    sys.exit(main())
