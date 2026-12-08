"""Measure temporary output in the selected database directory."""
import argparse
import json
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("directory", type=Path)
args = parser.parse_args()
files = sorted(args.directory.glob("*.tmp"))
print(json.dumps({"temporary_files": len(files),
                  "temporary_bytes": sum(file.stat().st_size for file in files)}))
