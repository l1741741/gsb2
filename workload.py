import argparse
from concurrent.futures import ThreadPoolExecutor, TimeoutError
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event, Lock

from register import Register


def run(mode):
    with TemporaryDirectory(prefix="account-segments-") as folder:
        ready, release, once = Event(), Event(), Lock()
        def pause():
            ready.set()
            if not release.wait(5):
                raise TimeoutError("Operation was not resumed")
        def rotate(account, segment):
            if mode == "rotate" and account == "A" and segment == 2 and once.acquire(blocking=False):
                pause()
        def reply(account, request):
            if mode == "reply" and account == "A" and request == "oldest":
                pause()
        database = Path(folder) / "state.db"
        register = Register(database, segment_size=1, rotate=rotate, reply=reply)
        register.add("A", 0)
        register.add("B", 100)
        register.cas("A", "seed", 0, 10)
        if mode == "idle":
            return {"returned": register.cas("A", "oldest", 1, 20), "history": register.history("A")}
        with ThreadPoolExecutor(max_workers=3) as workers:
            old = workers.submit(register.cas, "A", "oldest", 1, 20)
            assert ready.wait(5)
            new = workers.submit(register.cas, "A", "newest", 1 if mode == "rotate" else 2, 30)
            other = workers.submit(register.cas, "B", "different", 0, 120)
            try:
                try:
                    other_during = other.result(timeout=0.5)
                except TimeoutError:
                    other_during = None
                try:
                    newer_during = new.result(timeout=0.5)
                except TimeoutError:
                    newer_during = None
            finally:
                release.set()
            result = {
                "returned": [old.result(timeout=5), new.result(timeout=5)],
                "different_completed_during_pause": other_during,
                "newer_cas_completed_during_pause": newer_during,
                "history_after_reopen": Register(database, segment_size=1).history("A"),
            }
            other.result(timeout=5)
            return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("idle", "rotate", "reply"))
    print(json.dumps(run(parser.parse_args().mode), sort_keys=True))
