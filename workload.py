"""Run and measure an inventory reconciliation export."""
import argparse
import json
from contextlib import closing
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import threading
import tracemalloc

from inventory import Inventory


def measure(count, page_size, pause, wal_pressure=False):
    with TemporaryDirectory(prefix="reconcile-") as folder:
        service = Inventory(Path(folder) / "inventory.db")
        service.reset((sku, 100 + (sku % 19)) for sku in range(1, count + 1))
        first_page_received = threading.Event()
        write_window_ended = threading.Event()
        consumer_resumed = threading.Event()
        confirmed = []
        errors = []
        wal_samples = []
        transfers = (2, 3, 5, 7) + (1, -1) * 158 if wal_pressure else (2, 3, 5, 7)

        def transfer_stock():
            try:
                if not first_page_received.wait(10):
                    raise TimeoutError("Export did not reach the first page")
                for index, amount in enumerate(transfers):
                    source, destination = (1, count) if amount > 0 else (count, 1)
                    try:
                        service.transfer(source, destination, abs(amount), timeout=0.5)
                    except sqlite3.OperationalError as error:
                        if "locked" not in str(error):
                            raise
                        write_window_ended.set()
                        if not consumer_resumed.wait(10):
                            raise TimeoutError("Report consumer did not resume")
                        service.transfer(source, destination, abs(amount))
                    else:
                        if not consumer_resumed.is_set():
                            confirmed.append(index)
                    if wal_pressure and (index + 1) % 16 == 0:
                        with closing(service.connect(0.5)) as checkpointer:
                            checkpointer.execute("PRAGMA wal_checkpoint(PASSIVE)").fetchone()
                            wal = Path(folder) / "inventory.db-wal"
                            wal_samples.append(wal.stat().st_size if wal.exists() else 0)
            except Exception as error:
                errors.append(str(error))
            finally:
                write_window_ended.set()

        thread = None
        if pause:
            thread = threading.Thread(target=transfer_stock, daemon=True)
            thread.start()
        rows = units = scratch_peak = changed_rows = 0
        tracemalloc.start()
        try:
            stream = service.report(page_size)
            try:
                summary = next(stream)
                for page in stream:
                    rows += len(page)
                    units += sum(quantity for _, quantity in page)
                    changed_rows += sum(quantity != 100 + (sku % 19) for sku, quantity in page)
                    scratch_peak = max(scratch_peak, sum(
                        file.stat().st_size for file in Path(folder).iterdir()
                        if file.is_file() and file.name not in {
                            "inventory.db", "inventory.db-wal", "inventory.db-shm"
                        }
                    ))
                    if pause and rows == len(page):
                        first_page_received.set()
                        if not write_window_ended.wait(10):
                            raise TimeoutError("Write attempt did not finish")
                        consumer_resumed.set()
            finally:
                stream.close()
            _, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
            consumer_resumed.set()
            if thread is not None:
                thread.join(10)
        if errors:
            raise RuntimeError(errors)
        with closing(service.report(page_size)) as latest:
            latest_summary = next(latest)
        return {
            "summary": summary, "rows_sent": rows, "units_sent": units, "rows_differing_from_initial": changed_rows,
            "latest_report_summary": latest_summary,
            "transfers_confirmed_during_pause": len(confirmed),
            "peak_traced_bytes": peak, "visible_extra_files_peak_bytes": scratch_peak,
            "wal_peak_bytes": max(wal_samples, default=0),
        }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("case", choices=["idle", "paused", "wal", "memory"])
    parser.add_argument("--rows", type=int, default=1024)
    parser.add_argument("--page-size", type=int, default=64)
    args = parser.parse_args()
    if args.rows <= max(1, args.page_size) or args.page_size < 1:
        parser.error("choose positive page size and more rows than one page")
    if args.case == "memory":
        small = measure(2_000, args.page_size, False)
        large = measure(50_000, args.page_size, False)
        result = {
            "rows_2000": small, "rows_50000": large,
            "additional_peak_bytes": large["peak_traced_bytes"] - small["peak_traced_bytes"],
        }
    else:
        result = measure(args.rows, args.page_size, args.case in {"paused", "wal"}, args.case == "wal")
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()
