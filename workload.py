import argparse
from concurrent.futures import ThreadPoolExecutor, TimeoutError
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event

from quota import Quota


class Clock:
    now = 100
    def __call__(self):
        return self.now


def run(case):
    with TemporaryDirectory(prefix="quota-queue-") as directory:
        path = Path(directory) / "quota.db"
        clock = Clock()
        service = Quota(path, clock, 30)
        service.configure("standard", 20)
        service.configure("express", 10)
        lease = service.reserve("standard", "first", 5, 4)
        job = service.request_release("standard", lease)
        if case == "idle":
            return {"result": service.complete(job), "current": service.current("standard")}
        if case == "retention":
            clock.now += 5
            service.reserve("standard", "second", 7, 200)
            clock.now += 31
            service.collect()
            referenced = service.stats()
            outcome = service.complete(job)
            clock.now += 29
            service.collect()
            retained = service.stats()
            clock.now += 2
            service.collect()
            return {"referenced_after_retirement_horizon": referenced, "finish": outcome,
                    "retained_just_before_cleanup": retained, "after_completion_horizon": service.stats()}
        paused, proceed = Event(), Event()
        def pause():
            paused.set()
            if not proceed.wait(5):
                raise TimeoutError("Old completion was not resumed")
        with ThreadPoolExecutor(max_workers=2) as pool:
            late = pool.submit(service.complete, job, pause)
            assert paused.wait(5)
            clock.now += 5
            reopened = Quota(path, clock, 30)
            successor_deadline = clock.now + 90
            successor = reopened.reserve("standard", "second", 7, 90)
            def other_queue():
                token = reopened.reserve("express", "other", 3, 10)
                return reopened.complete(reopened.request_release("express", token))
            worker = pool.submit(other_queue)
            try:
                other_result = worker.result(timeout=1)
            except TimeoutError:
                other_result = None
            finally:
                proceed.set()
            outcome = late.result(timeout=5)
            worker.result(timeout=5)
        after = reopened.current("standard")
        replay = reopened.complete(job)
        retained = reopened.stats()
        clock.now += 31
        reopened.collect()
        retained_after = reopened.stats()
        replay_after = reopened.complete(job)
        current_after_collection = reopened.current("standard")
        clock.now = successor_deadline - 1
        successor_before_deadline = reopened.current("standard")
        clock.now = successor_deadline
        return {"successor": successor, "current_after_late_finish": after, "finish": outcome, "replay": replay,
                "other_queue_before_resume": other_result, "retained_before_horizon": retained,
                "retained_after_horizon": retained_after, "replay_after_horizon": replay_after,
                "current_after_collection": current_after_collection,
                "successor_one_second_before_original_deadline": successor_before_deadline,
                "successor_at_original_deadline": reopened.current("standard")}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("case", choices=("idle", "restart", "retention"))
    print(json.dumps(run(parser.parse_args().case), sort_keys=True))
