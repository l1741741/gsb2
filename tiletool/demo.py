"""Self-contained acceptance scenario (README section 6).

Creates an RGBA test image whose width and height are both not divisible by
the tile size, with fully transparent pixels that still carry a bright
"residual" RGB, an antialiased semi-transparent diagonal stroke, and a few
marker blocks.  Then it:

1. builds a pyramid with overlap;
2. compares the whole level 1 and level 2 pixels against a direct
   whole-level render from the source (bit-for-bit);
3. checks the bottom-right tile's stored size and that it does not extend
   past the image;
4. queries a rectangle that crosses four tiles and stitches it back, then
   compares against the same crop of the direct whole-level render.

Everything is written under a temporary directory, which is kept when
``--keep`` is given; otherwise it is deleted after the report is printed.
"""

from __future__ import annotations

import array
import json
import os
import shutil
import sys
import tempfile

from . import imaging, pngio, pyramid


WIDTH = 151
HEIGHT = 103
TILE_SIZE = 48
OVERLAP = 6


def make_acceptance_image():
    """151 x 103 RGBA image; neither side is divisible by tile size 48."""
    px = array.array("H", bytes(WIDTH * HEIGHT * 8))

    def put(x, y, r, g, b, a):
        i = (y * WIDTH + x) * 4
        px[i] = r
        px[i + 1] = g
        px[i + 2] = b
        px[i + 3] = a

    maxval = 255
    for y in range(HEIGHT):
        for x in range(WIDTH):
            # Every "transparent" pixel hides magenta RGB; any correct
            # premultiplied pipeline must ignore it.
            if (x // 16 + y // 16) % 2 == 0:
                put(x, y, 255, 0, 255, 0)
            else:
                put(x, y, 0, 255, 0, 0)

    # Semi-transparent antialiased diagonal stroke from (10,8) to (140,88).
    steps = 260
    for n in range(steps + 1):
        t = n / steps
        x = 10 + (140 - 10) * t
        y = 8 + (88 - 8) * t
        for dx, dy, alpha in (
            (int(x), int(y), 255),
            (int(x) + 1, int(y), 140),
            (int(x), int(y) + 1, 140),
            (int(x) + 1, int(y) + 1, 70),
        ):
            if 0 <= dx < WIDTH and 0 <= dy < HEIGHT:
                put(dx, dy, 20, 60, 220, alpha)

    # Opaque markers near all four edges so clipping is visible.
    for y in range(HEIGHT):
        for x in range(WIDTH):
            if x < 2 or y < 2 or x >= WIDTH - 2 or y >= HEIGHT - 2:
                if px[(y * WIDTH + x) * 4 + 3] == 255:
                    put(x, y, 255, 255, 255, 255)
            if (x - WIDTH + 3) ** 2 + (y - HEIGHT + 3) ** 2 < 9:
                put(x, y, 255, 200, 0, 255)
    return pngio.Image(WIDTH, HEIGHT, 8, True, px)


def run(as_json=False, keep=False, quiet=False, return_result=True):
    """Run the scenario.  Returns 0/1 (or the result dict for ``quiet`` callers)."""
    result = _run_scenario(keep=keep)
    if not quiet:
        if as_json:
            print(json.dumps(result, indent=2, ensure_ascii=False))
        else:
            print_report(result)
    if not keep:
        shutil.rmtree(os.path.dirname(result["output_dir"]))
    return result if quiet else (0 if result["ok"] else 1)


def _run_scenario(keep=False):
    tmp = tempfile.mkdtemp(prefix="tiletool-demo-")
    source_path = os.path.join(tmp, "acceptance-rgba-151x103.png")
    pngio.write_png(source_path, make_acceptance_image())
    output_dir = os.path.join(tmp, "tiles")
    result = {
        "source": source_path,
        "output_dir": output_dir,
        "tile_size": TILE_SIZE,
        "overlap": OVERLAP,
        "steps": {},
    }
    ok = True

    result["steps"]["build"] = "running"
    built = pyramid.build_pyramid(source_path, output_dir, TILE_SIZE, OVERLAP)
    manifest = pyramid.read_manifest(output_dir)
    layouts = pyramid.manifest_layouts(manifest)
    result["steps"]["build"] = "ok"
    result["levels"] = [
        {"index": l.index, "width": l.width, "height": l.height,
         "columns": l.columns, "rows": l.rows}
        for l in layouts
    ]

    source = pngio.read_png(source_path)
    for layout in layouts:
        if layout.index == 0:
            continue
        truth = imaging.resample_region(source, layout.width, layout.height)
        stitched = pyramid.stitch_level(layout, output_dir)
        same = imaging.images_equal(truth, stitched)
        result["steps"][f"level-{layout.index}-pixels"] = (
            "ok" if same else imaging.diff_summary(truth, stitched)
        )
        ok = ok and same

    # Bottom-right tile of the finest multi-tile level (level 0).
    level0 = layouts[0]
    last_row = level0.rows - 1
    last_col = level0.columns - 1
    record = next(
        r for r in level0.tile_records()
        if r["column"] == last_col and r["row"] == last_row
    )
    content = record["content_rect"]
    file_rect = record["file_rect"]
    tile = pngio.read_png(os.path.join(output_dir, record["path"]))
    expected_w = WIDTH - last_col * TILE_SIZE
    expected_h = HEIGHT - last_row * TILE_SIZE
    checks = {
        "path": record["path"],
        "content": content,
        "file": file_rect,
        "stored_size": [tile.width, tile.height],
        "expected_content_size": [expected_w, expected_h],
        "inside_source": (
            content["x"] + content["width"] <= WIDTH
            and content["y"] + content["height"] <= HEIGHT
            and file_rect["x"] >= 0 and file_rect["y"] >= 0
            and file_rect["x"] + file_rect["width"] <= WIDTH
            and file_rect["y"] + file_rect["height"] <= HEIGHT
        ),
        "content_matches_size": (
            [content["width"], content["height"]] == [expected_w, expected_h]
        ),
        "file_covers_content": (
            file_rect["x"] <= content["x"] and file_rect["y"] <= content["y"]
            and file_rect["x"] + file_rect["width"] >= content["x"] + content["width"]
            and file_rect["y"] + file_rect["height"] >= content["y"] + content["height"]
        ),
    }
    good = (
        checks["inside_source"]
        and checks["content_matches_size"]
        and checks["file_covers_content"]
        and tile.width == file_rect["width"]
        and tile.height == file_rect["height"]
    )
    result["steps"]["bottom-right-tile"] = "ok" if good else checks
    result["bottom_right_tile"] = checks
    ok = ok and good

    # A source rectangle crossing four level-1 tiles (the level-1 grid is
    # 2 x 2; the seam is at level pixel 48, i.e. source pixel ~95).
    level1 = layouts[1]
    query = {"x": 80, "y": 80, "width": 30, "height": 20}
    hits = pyramid.find_tiles(level1, output_dir, WIDTH, HEIGHT, query)
    stitched_query = pyramid.stitch_source_rect(level1, output_dir, WIDTH, HEIGHT, query)
    # Map exactly the way the stitcher does, so the comparison uses the same
    # level rectangle as the tiles.
    from .layout import clamp_source_rect, source_rect_to_level

    clipped = clamp_source_rect(
        WIDTH, HEIGHT, query["x"], query["y"], query["width"], query["height"]
    )
    level_query = source_rect_to_level(WIDTH, HEIGHT, level1.width, level1.height, clipped)
    truth_query = imaging.resample_region(
        source, level1.width, level1.height,
        level_query["x"], level_query["y"], level_query["width"], level_query["height"],
    )
    four = len(hits) >= 4
    same_query = stitched_query is not None and imaging.images_equal(truth_query, stitched_query)
    result["query"] = {
        "level": 1,
        "source_rect": query,
        "level_rect": level_query,
        "tiles": [r["path"] for r in hits],
        "tile_count": len(hits),
        "crosses_four_tiles": four,
        "stitched_size": None if stitched_query is None else [stitched_query.width, stitched_query.height],
        "matches_ground_truth": same_query,
    }
    result["steps"]["cross-tile-query"] = "ok" if (four and same_query) else result["query"]
    ok = ok and four and same_query

    # Outside-the-image query returns an empty result.
    outside = {"x": WIDTH + 5, "y": HEIGHT + 5, "width": 10, "height": 10}
    outside_hits = pyramid.find_tiles(level1, output_dir, WIDTH, HEIGHT, outside)
    outside_stitched = pyramid.stitch_source_rect(level1, output_dir, WIDTH, HEIGHT, outside)
    result["outside_query"] = {
        "source_rect": outside,
        "tiles": [r["path"] for r in outside_hits],
        "stitched": outside_stitched,
    }
    empty_ok = outside_hits == [] and outside_stitched is None
    result["steps"]["outside-query-empty"] = "ok" if empty_ok else result["outside_query"]
    ok = ok and empty_ok

    result["ok"] = ok
    result["reproduce"] = (
        f"python3 -m tiletool build {source_path} -o {os.path.dirname(output_dir)} "
        f"-s {TILE_SIZE} -m {OVERLAP} && "
        f"python3 -m tiletool verify {output_dir}"
    )
    if not keep:
        result["temp_dir"] = tmp
        result["note"] = "temporary directory removed; pass --keep to inspect files"
    else:
        result["note"] = "temporary directory kept"

    return result


def print_report(result):
    print(f"source image : {result['source']}")
    print(f"tile size    : {result['tile_size']}  overlap: {result['overlap']}")
    print(f"levels       : {result['levels']}")
    print()
    for name, value in result["steps"].items():
        print(f"  [{value if value == 'ok' else 'FAIL'}] {name}"
              + ("" if value == "ok" else f": {value}"))
    print()
    print(f"overall      : {'PASS' if result['ok'] else 'FAIL'}")


if __name__ == "__main__":  # pragma: no cover
    sys.exit(run())
