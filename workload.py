import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from pages import Reports


class Clock:
    value = 100
    def __call__(self):
        return self.value


def run(mode, rounds):
    with TemporaryDirectory(prefix="paging-report-") as folder:
        clock = Clock()
        reports = Reports(Path(folder) / "reports.db", clock)
        reports.publish([(i, f"east-{i}") for i in range(1, 9)])
        reader = reports.open(10)
        first = reports.page(reader, None, 3)
        if mode == "idle":
            return {"first": first, "tail": reports.page(reader, 3, 10)}
        discard = reports.open(10) if mode == "shared" else None
        with ThreadPoolExecutor(max_workers=1) as pool:
            updated = pool.submit(reports.publish, [(i, f"west-{i}") for i in range(2, 10)]).result(timeout=3)
        if discard is None:
            discard = reports.open(10)
            reports.publish([(1, "south")])
        cancelled = reports.cancel(discard)
        reports.collect()
        clock.value += 8
        try:
            generation = reports.renew(reader, 10)
        except KeyError:
            generation = None
        clock.value += 3
        try:
            tail = reports.page(reader, 3, 10)
        except KeyError:
            tail = None
        retained = []
        for i in range(rounds):
            reports.publish([(1, f"new-{i}")])
            reports.collect()
            retained.append(reports.retained())
        clock.value += 20
        reports.collect()
        return {"first": first, "tail": tail, "cancelled": cancelled, "published_while_between_pages": updated,
                "renewed_generation": generation, "retained_while_active": retained,
                "retained_after_expiry": reports.retained()}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("idle", "shared", "separate"))
    parser.add_argument("--rounds", type=int, default=8)
    args = parser.parse_args()
    print(json.dumps(run(args.mode, args.rounds), sort_keys=True))
