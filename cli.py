import argparse
import json
from pathlib import Path

from store import Store

parser = argparse.ArgumentParser()
parser.add_argument("directory", type=Path)
parser.add_argument("--volume-bytes", type=int, default=256 * 1024)
sub = parser.add_subparsers(dest="command", required=True)
add = sub.add_parser("import")
add.add_argument("transaction")
add.add_argument("input", type=Path)
add.add_argument("--interrupt")
read = sub.add_parser("get")
read.add_argument("keys", nargs="+")
a = parser.parse_args()
db = Store(a.directory, a.volume_bytes)
if a.command == "import":
    db.import_rows(a.transaction, list(json.loads(a.input.read_text()).items()), interrupt=a.interrupt)
    print("ack")
else:
    print(json.dumps({key: db.state.get(key) for key in a.keys}, ensure_ascii=False))
