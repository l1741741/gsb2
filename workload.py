import argparse
from concurrent.futures import ThreadPoolExecutor, TimeoutError
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event

from closebook import ClosingBook


def run(case):
    with TemporaryDirectory(prefix="closing-") as folder:
        book = ClosingBook(Path(folder) / "close.db")
        book.reset({10: 110, 20: 95, 40: 65})
        first = book.report()
        ready, proceed = Event(), Event()
        def pause():
            ready.set()
            if not proceed.wait(8):
                raise TimeoutError("paused operation did not resume")
        confirmed_before_resuming = []
        def change():
            for account, balance in ((20, None), (40, 58), (50, 59)):
                book.change(account, balance)
                if not proceed.is_set():
                    confirmed_before_resuming.append(account)
        recent_read = None
        with ThreadPoolExecutor(max_workers=3) as pool:
            if case == "idle":
                book.rebuild()
            elif case == "rebuild":
                worker = pool.submit(book.rebuild, pause)
                assert ready.wait(5)
                query = pool.submit(book.report)
                try:
                    recent_read = query.result(timeout=1)
                except TimeoutError:
                    pass
                writer = pool.submit(change)
                try:
                    writer.result(timeout=1)
                except TimeoutError:
                    pass
                finally:
                    proceed.set()
                worker.result(timeout=5)
                writer.result(timeout=5)
            else:
                worker = pool.submit(book.report, pause)
                assert ready.wait(5)
                try:
                    change()
                    book.rebuild()
                finally:
                    proceed.set()
                recent_read = worker.result(timeout=5)
        return {"first_report": first, "overlapping_report": recent_read,
                "latest_report": book.report(),
                "writes_confirmed_during_rebuild": len(confirmed_before_resuming) if case == "rebuild" else None,
                "query_completed_during_rebuild": (
                    recent_read is not None if case == "rebuild" else None
                )}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("case", choices=("idle", "rebuild", "switch"))
    print(json.dumps(run(parser.parse_args().case), sort_keys=True))
