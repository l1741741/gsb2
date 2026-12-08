import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event

from cachefeed import Cache, Feed


def run(mode, rounds):
    with TemporaryDirectory(prefix="cache-feed-") as folder:
        feed = Feed(Path(folder) / "feed.db")
        cache = Cache(feed)
        feed.commit([("title", "tea"), ("old", "12"), ("available", "7")])
        cache.refresh()
        first = cache.pin()
        feed.commit([("old", None), ("available", "8"), ("new", "draft"),
                     ("new", "ready"), ("season", "winter")])
        waiting, release = Event(), Event()
        def stall(position):
            if position == 3 and mode == "overlap":
                waiting.set()
                if not release.wait(5):
                    raise TimeoutError("Refresh was not resumed")
        def read():
            view = cache.pin()
            try:
                return view.read()
            finally:
                view.close()
        during = None
        write_checkpoint = None
        with ThreadPoolExecutor(max_workers=3) as workers:
            operation = workers.submit(cache.refresh, stall)
            if mode == "overlap":
                assert waiting.wait(5)
                try:
                    during = workers.submit(read).result(timeout=1)
                    write_checkpoint = workers.submit(feed.commit, [("received-later", "yes")]).result(timeout=1)
                finally:
                    release.set()
            operation.result(timeout=5)
        completed = read()
        old_read = first.read()
        retired = []
        for counter in range(rounds):
            feed.commit([("cycle", str(counter))])
            cache.refresh()
            retired.append(cache.stats()["retired_views"])
        first.close()
        return {"during": during, "new_write_checkpoint": write_checkpoint, "completed": completed,
                "existing_view": old_read, "retired_across_publications": retired,
                "remaining_retired": cache.stats()["retired_views"], "latest": read()}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("idle", "overlap"))
    parser.add_argument("--rounds", type=int, default=9)
    args = parser.parse_args()
    print(json.dumps(run(args.mode, args.rounds), sort_keys=True))
