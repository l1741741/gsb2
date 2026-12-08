import argparse
from concurrent.futures import TimeoutError
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event

from appendstream import Publisher


def run(case):
    with TemporaryDirectory(prefix="append-stream-") as folder:
        database = Path(folder) / "stream.db"
        entered, release = Event(), Event()
        def wait(partition, request):
            if case == "pressure" and request == "order-1":
                entered.set()
                if not release.wait(7):
                    raise TimeoutError("Flush did not resume")
        publisher = Publisher(database, before_flush=wait)
        try:
            first = publisher.submit("north", "order-1", "pieces=3")
            if case == "idle":
                return {"receipts": [first.result(timeout=5)], "history": publisher.history("north")}
            assert entered.wait(5)
            other = publisher.submit("south", "order-5", "pieces=2")
            try:
                other_done = other.result(timeout=0.5)
            except TimeoutError:
                other_done = None
            cancel = publisher.submit("north", "cancel", "pieces=5")
            second = publisher.submit("north", "order-2", "pieces=7")
            cancelled = cancel.cancel()
            third = publisher.submit("north", "order-3", "pieces=9")
            overflow = publisher.submit("north", "order-4", "pieces=11")
            queued = publisher.pending("north")
            overflow_before_resume = overflow.result(timeout=0.5) if overflow.done() else None
            release.set()
            output = {
                "receipts": [item.result(timeout=5) for item in (first, second, third, overflow)],
                "cancelled": cancelled, "peak_pending_at_capacity": queued,
                "overflow_before_resume": overflow_before_resume,
                "unrelated_confirmed_while_paused": other_done,
                "history": publisher.history("north"),
            }
        finally:
            release.set()
            publisher.close()
        reopened = Publisher(database)
        try:
            output["history_after_reopen"] = reopened.history("north")
        finally:
            reopened.close()
        return output


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("case", choices=("idle", "pressure"))
    print(json.dumps(run(parser.parse_args().case), sort_keys=True))
