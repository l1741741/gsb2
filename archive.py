"""Export closed journals to a file for the reconciliation tool."""
from pathlib import Path
from engine import encode, records

def export(root, destination, lower, upper):
    root, destination = Path(root), Path(destination)
    paths = sorted(root.glob("log-*.wal"), key=lambda p: int(p.stem.split("-")[1]))
    if (root / "active.wal").exists():
        paths.append(root / "active.wal")
    count = 0
    with destination.open("wb") as out:
        for path in paths:
            for entry in records(path):
                if lower < entry[0] <= upper:
                    out.write(encode(entry) + bytes([10]))
                    count += 1
    return count
