import hashlib
import json
from pathlib import Path
import sys
import tempfile
import tracemalloc

from archive import export
from engine import CorruptStore, frame

def ids(path):
    with path.open("rb") as inp:
        return [json.loads(line)[0] for line in inp if line.strip()]

def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()

def observe(root, profile):
    total = {"normal": 8, "incident": 360, "control": 520}[profile]
    split = total // 2
    first, second = root / "log-9.wal", root / "log-10.wal"
    pending = root / "active.wal"
    for begin, end, path in [(1, split + 1, first), (split + 1, total + 1, second)]:
        with path.open("wb") as out:
            for seq in range(begin, end):
                blob = "x" * 64_000 + str(seq) if profile != "normal" else str(seq)
                out.write(frame([seq, f"t-{seq}", [["set", "receipt", blob]]]))
    destination = root / "archive.ndjson"
    lower = split - 2
    upper = {"normal": total - 1, "incident": total + 1, "control": total - 5}[profile]
    previous = b'[0,"old",[["set","receipt","archived"]]]' + bytes([10])
    destination.write_bytes(previous)
    if profile != "normal":
        pending.write_bytes(frame([total + 1, "pending", [["set", "receipt", "unsealed"]]]))
        # Withdraw the last part of the second volume to reproduce an interrupted copy.
        with second.open("r+b") as damaged:
            damaged.seek(-9 if profile == "incident" else -21, 2)
            removed = damaged.read()
            damaged.seek(-len(removed), 2)
            damaged.truncate()
        input_image = digest(second)
        before_failure = set(root.iterdir())
        try:
            export(root, destination, lower, upper)
            rejected = False
        except (CorruptStore, ValueError):
            rejected = True
        preserved = destination.read_bytes() == previous
        source_preserved = digest(second) == input_image
        failed_files = sorted(p.name for p in set(root.iterdir()) - before_failure)
        with second.open("ab") as restored:
            restored.write(removed)
    else:
        rejected = None
        preserved = source_preserved = None
        failed_files = []
    tracemalloc.start()
    lines = export(root, destination, lower, upper)
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    exported = ids(destination)
    old_hash = digest(destination)
    again = export(root, destination, lower, upper)
    log_sizes = {path.name: path.stat().st_size for path in root.glob("*.wal")}
    return {"rejected": rejected, "archive_preserved": preserved, "source_preserved": source_preserved,
            "lines": lines, "first": exported[0], "last": exported[-1],
            "consecutive": exported == list(range(lower + 1, min(upper, total) + 1)),
            "failed_files": failed_files,
            "repeat_same": again == lines and old_hash == digest(destination),
            "scratch_left": len(list(root.glob(".archive-*"))), "source_log_sizes": log_sizes}, peak

if __name__ == "__main__":
    profile = sys.argv[1] if len(sys.argv) == 2 else ""
    if profile not in ("normal", "incident", "control"):
        raise SystemExit("python3 probe.py normal|incident|control")
    with tempfile.TemporaryDirectory(prefix="segment-archive-") as directory:
        result, peak = observe(Path(directory), profile)
        print(json.dumps({"profile": profile, "result": result, "peak_bytes": peak}, ensure_ascii=False))
