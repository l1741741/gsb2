"""Count WAL volumes in a producer data directory."""
import argparse
import json
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("directory", type=Path)
args = parser.parse_args()
print(json.dumps({"wal_volumes": len(list(args.directory.glob("*.wal")))}))
