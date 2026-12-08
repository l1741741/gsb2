"""Export closed journals to a file for the reconciliation tool."""
import os
from pathlib import Path
from engine import encode, records, sync_dir

def export(root, destination, lower, upper):
    root, destination = Path(root), Path(destination)
    # Only sealed volumes are exported; the active journal is still being written.
    paths = sorted(root.glob("log-*.wal"), key=lambda p: int(p.stem.split("-")[1]))
    count = 0
    stage = destination.with_name(f".archive-{destination.name}.pending")
    try:
        with stage.open("wb") as out:
            for path in paths:
                for entry in records(path):
                    if lower < entry[0] <= upper:
                        out.write(encode(entry) + bytes([10]))
                        count += 1
            out.flush()
            os.fsync(out.fileno())
        os.replace(stage, destination)
        sync_dir(destination.parent)
    except BaseException:
        # A damaged or incomplete volume must not leave a half-written archive
        # behind, and the previous archive stays untouched.
        stage.unlink(missing_ok=True)
        raise
    return count
