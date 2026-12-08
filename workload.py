"""Exercise reservation confirmation with an optional blocked intake call."""
import argparse
from concurrent.futures import ThreadPoolExecutor, TimeoutError
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event

from stock import Inventory


def measure(contended, capacity):
    entered, resume = Event(), Event()
    def intake(item, request):
        if contended and request == "cart-1":
            entered.set()
            if not resume.wait(5):
                raise TimeoutError("Intake did not resume")

    with TemporaryDirectory(prefix="warehouse-") as directory:
        service = Inventory(Path(directory) / "stock.db", intake=intake)
        service.reset({"blue": capacity, "green": 10})
        same_item_before_resume = None
        if not contended:
            first = service.reserve("blue", "cart-1", capacity - 1)
            second = service.reserve("blue", "cart-2", 2)
            unrelated_progress = None
        else:
            with ThreadPoolExecutor(max_workers=3) as pool:
                first = pool.submit(service.reserve, "blue", "cart-1", capacity - 1)
                if not entered.wait(5):
                    raise TimeoutError("Intake did not pause")
                second = pool.submit(service.reserve, "blue", "cart-2", 2)
                other = pool.submit(service.reserve, "green", "cart-3", 2)
                try:
                    same_item_before_resume = second.result(timeout=0.25)
                except TimeoutError:
                    pass
                try:
                    unrelated_progress = other.result(timeout=1)["accepted"]
                except TimeoutError:
                    unrelated_progress = False
                finally:
                    resume.set()
                first, second = first.result(timeout=5), second.result(timeout=5)
                other.result(timeout=5)
        reopened = Inventory(service.path)
        retry = reopened.reserve("blue", "cart-1", capacity - 1)
        return {
            "receipts": [first, second, retry], "confirmed_log": service.history("blue"),
            "remaining": reopened.balance("blue"), "unrelated_confirmed_during_pause": unrelated_progress,
            "same_item_receipt_before_resume": same_item_before_resume, "retry_after_reopen": retry,
        }


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("case", choices=("idle", "contended"))
    parser.add_argument("--capacity", type=int, default=10)
    arguments = parser.parse_args()
    if arguments.capacity < 3:
        parser.error("capacity must be at least 3")
    print(json.dumps(measure(arguments.case == "contended", arguments.capacity), sort_keys=True))
