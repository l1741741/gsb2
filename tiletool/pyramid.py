"""Build tile pyramids, write manifests, stitch tiles back, and verify.

Every tile is rendered *directly from the source* for its own level
rectangle using the same deterministic weights as a whole-level render, so

    tile pixels == crop(whole level rendered from source, tile rectangle)

holds bit-for-bit (this is the seam/edge invariant).  Because of that, tiles
can be generated one at a time without holding a whole level in memory, and
overlap margins never leak into the stitched result: stitching reads only
each tile's ``content_rect``.
"""

from __future__ import annotations

import array
import json
import os

from . import imaging, pngio
from .layout import (
    build_layouts,
    clamp_source_rect,
    rect,
    source_rect_to_level,
)

TOOL_VERSION = "1.0"


class LevelError(RuntimeError):
    """A failed image/level, reported with enough context to locate it."""

    def __init__(self, source, level_index, message):
        self.source = source
        self.level_index = level_index
        self.message = message
        super().__init__(f"{source}: level {level_index}: {message}")


class BuildResult:
    def __init__(self, source, output_dir):
        self.source = source
        self.output_dir = output_dir
        self.manifest = None
        self.failures = []
        self.completed_levels = []


# ---------------------------------------------------------------------------
# Building


def build_pyramid(source_path, output_dir, tile_size=256, overlap=0, on_level=None):
    """Render every level of the pyramid for ``source_path`` into ``output_dir``.

    Writing is best-effort per tile: a failure is recorded with its source
    path and level index, the tiles already written (including earlier
    levels) stay on disk, and the source file is never touched.  At the end
    a manifest is written (recording the failures), then :class:`LevelError`
    is raised if anything failed.

    ``on_level(layout, done, total)`` is an optional progress callback.
    """
    if tile_size < 1:
        raise ValueError("tile_size must be >= 1")
    if not 0 <= overlap <= tile_size:
        raise ValueError("overlap must be between 0 and tile_size")

    with open(source_path, "rb"):
        pass  # readability is checked before creating any output directory
    source = pngio.read_png(source_path)
    os.makedirs(output_dir, exist_ok=True)
    result = BuildResult(source_path, output_dir)
    layouts = build_layouts(source.width, source.height, tile_size, overlap)

    def write_manifest(*, complete):
        payload = _manifest(source, source_path, output_dir, tile_size, overlap, layouts)
        payload["complete"] = complete
        payload["completed_levels"] = list(result.completed_levels)
        payload["failures"] = [
            {key: failure[key] for key in ("level", "path", "message")}
            for failure in result.failures
        ]
        _atomic_write_json(os.path.join(output_dir, "manifest.json"), payload)
        return payload

    try:
        for layout in layouts:
            _write_level(result, source, layout)
            if not result.failures:
                result.completed_levels.append(layout.index)
            if on_level is not None:
                on_level(layout, layout.index + 1, len(layouts))
            if result.failures:
                break  # stop at the failed level; keep what is on disk
    finally:
        result.manifest = write_manifest(complete=not result.failures)

    if result.failures:
        first = result.failures[0]
        exc = first.get("error")
        raise LevelError(source_path, first["level"], first["message"]) from exc
    return result


def _render_tile_region(source, layout, level_rect):
    """Render one tile's rectangle straight from the source."""
    if layout.index == 0:
        return pngio.crop(source, level_rect["x"], level_rect["y"],
                          level_rect["width"], level_rect["height"])
    return imaging.resample_region(
        source,
        layout.width,
        layout.height,
        level_rect["x"],
        level_rect["y"],
        level_rect["width"],
        level_rect["height"],
    )


def _write_level(result, source, layout):
    for record in layout.tile_records():
        file_r = record["file_rect"]
        target = os.path.join(result.output_dir, record["path"])
        try:
            tile = _render_tile_region(source, layout, file_r)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            pngio.write_png(target, tile)
        except Exception as exc:  # noqa: BLE001 - recorded, then reported
            result.failures.append(
                {
                    "level": layout.index,
                    "path": record["path"],
                    "message": f"{type(exc).__name__}: {exc}",
                    "error": exc,
                }
            )
            return  # keep earlier tiles/levels; move on to the next image


def _manifest(source, source_path, output_dir, tile_size, overlap, layouts):
    return {
        "format": "tiletool-pyramid",
        "version": TOOL_VERSION,
        "source": {
            "path": os.path.abspath(source_path),
            "name": os.path.basename(source_path),
            "width": source.width,
            "height": source.height,
            "bit_depth": source.bit_depth,
            "has_alpha": source.has_alpha,
        },
        "tile_size": tile_size,
        "overlap": overlap,
        "coordinate_system": {
            "origin": "top-left of each level image",
            "x": "right",
            "y": "down",
            "level_to_source": "x_src = x_level * source.width / level.width (same for y)",
        },
        "levels": [layout.to_json() for layout in layouts],
        "output_dir": os.path.abspath(os.path.dirname(output_dir) + "/" + os.path.basename(output_dir)),
    }


def _atomic_write_json(path, payload):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, path)


# ---------------------------------------------------------------------------
# Reading a built pyramid


def read_manifest(output_dir):
    with open(os.path.join(output_dir, "manifest.json"), encoding="utf-8") as handle:
        return json.load(handle)


def manifest_layouts(manifest):
    """Rebuild :class:`LevelLayout` objects from manifest data (no source)."""
    from .layout import LevelLayout

    layouts = []
    for level in manifest["levels"]:
        layout = LevelLayout(
            level["index"],
            level["width"],
            level["height"],
            level["tile_size"],
            level["overlap"],
        )
        layouts.append(layout)
    return layouts


def _level_pixel_buffer(layout, output_dir, level_rect=None, bit_depth=None, has_alpha=None):
    """Stitch ``level_rect`` (or the whole level) from tile content pixels."""
    if level_rect is None:
        level_rect = rect(0, 0, layout.width, layout.height)
    buffer = array.array("H", bytes(level_rect["width"] * level_rect["height"] * 8))
    covered = False
    for record in layout.tile_records():
        content = record["content_rect"]
        cut = rect(
            max(level_rect["x"], content["x"]),
            max(level_rect["y"], content["y"]),
            min(level_rect["x"] + level_rect["width"], content["x"] + content["width"]),
            min(level_rect["y"] + level_rect["height"], content["y"] + content["height"]),
        )
        cut["width"] = (min(level_rect["x"] + level_rect["width"], content["x"] + content["width"])
                        - max(level_rect["x"], content["x"]))
        cut["height"] = (min(level_rect["y"] + level_rect["height"], content["y"] + content["height"])
                         - max(level_rect["y"], content["y"]))
        if cut["width"] <= 0 or cut["height"] <= 0:
            continue
        covered = True
        tile = pngio.read_png(os.path.join(output_dir, record["path"]))
        bit_depth = tile.bit_depth if bit_depth is None else bit_depth
        has_alpha = tile.has_alpha if has_alpha is None else has_alpha
        origin_x = record["origin"]["x"]
        origin_y = record["origin"]["y"]
        for y in range(cut["height"]):
            src = ((cut["y"] - origin_y + y) * tile.width + (cut["x"] - origin_x)) * 4
            dst = ((cut["y"] - level_rect["y"] + y) * level_rect["width"]
                   + (cut["x"] - level_rect["x"])) * 4
            buffer[dst : dst + cut["width"] * 4] = tile.pixels[src : src + cut["width"] * 4]
    if not covered:
        return None
    return buffer, bit_depth, has_alpha


def stitch_level(layout, output_dir):
    """Reassemble an entire level from its tiles' content rectangles."""
    built = _level_pixel_buffer(layout, output_dir)
    if built is None:
        raise FileNotFoundError(f"level {layout.index} has no readable tiles in {output_dir}")
    buffer, bit_depth, has_alpha = built
    return pngio.Image(layout.width, layout.height, bit_depth, has_alpha, buffer)


def stitch_source_rect(layout, output_dir, source_width, source_height, query):
    """Stitch a source-coordinate rectangle for one level.

    Fully outside the source image -> ``None``.  Crossing the boundary is
    clipped to the real extent; nothing outside it is invented.  The result
    is in level coordinates.
    """
    clipped = clamp_source_rect(
        source_width, source_height, query["x"], query["y"], query["width"], query["height"]
    )
    if clipped is None:
        return None
    level_rect = source_rect_to_level(
        source_width, source_height, layout.width, layout.height, clipped
    )
    if level_rect is None:
        return None
    built = _level_pixel_buffer(layout, output_dir, level_rect)
    if built is None:
        return None
    buffer, bit_depth, has_alpha = built
    return pngio.Image(level_rect["width"], level_rect["height"], bit_depth, has_alpha, buffer)


def find_tiles(layout, output_dir, source_width, source_height, query):
    """Return the tile records covering a source rectangle at one level."""
    return layout.tiles_for_source_rect(source_width, source_height, query)


# ---------------------------------------------------------------------------
# Verification


def render_level_from_source(source, layout):
    """Ground truth for a whole level, rendered from the original."""
    if layout.index == 0:
        return source
    return imaging.resample_region(source, layout.width, layout.height)


def verify_pyramid(source_path, output_dir, whole_level_limit=8_000_000):
    """Compare a written pyramid with ground truth rendered from ``source_path``.

    Checks per level:

    * each tile file == the same rectangle cut from the whole level rendered
      from source (the tile-seam invariant, including overlap margins);
    * the level stitched from content rectangles == the whole level rendered
      from source (skipped, and reported as such, when the level exceeds
      ``whole_level_limit`` pixels to keep memory bounded).

    Returns ``{"ok": bool, "problems": [...], "checks": {...}}``.
    """
    source = pngio.read_png(source_path)
    manifest = read_manifest(output_dir)
    if manifest["source"]["width"] != source.width or manifest["source"]["height"] != source.height:
        return {
            "ok": False,
            "problems": [{"check": "source-size", "detail": "manifest size differs from source"}],
            "checks": {},
        }
    layouts = manifest_layouts(manifest)
    problems = []
    tile_checks = 0
    level_checks = 0
    skipped = []

    for layout in layouts:
        whole = None
        if layout.width * layout.height <= whole_level_limit:
            whole = render_level_from_source(source, layout)
            stitched = stitch_level(layout, output_dir)
            if not imaging.images_equal(whole, stitched):
                problems.append(
                    {
                        "check": "whole-level",
                        "level": layout.index,
                        "detail": imaging.diff_summary(whole, stitched),
                    }
                )
            level_checks += 1
        else:
            skipped.append(layout.index)

        for record in layout.tile_records():
            file_r = record["file_rect"]
            expected = _expected_tile(source, layout, file_r, whole)
            tile = pngio.read_png(os.path.join(output_dir, record["path"]))
            tile_checks += 1
            if not imaging.images_equal(expected, tile):
                problems.append(
                    {
                        "check": "tile-vs-level",
                        "level": layout.index,
                        "path": record["path"],
                        "detail": imaging.diff_summary(expected, tile),
                    }
                )

    return {
        "ok": not problems,
        "problems": problems,
        "checks": {
            "tiles": tile_checks,
            "levels": level_checks,
            "levels_skipped": skipped,
        },
    }


def _expected_tile(source, layout, file_rect, whole_level):
    if whole_level is not None:
        return pngio.crop(
            whole_level, file_rect["x"], file_rect["y"], file_rect["width"], file_rect["height"]
        )
    return _render_tile_region(source, layout, file_rect)


def level_by_index(manifest, index):
    for level in manifest["levels"]:
        if level["index"] == index:
            return level
    raise KeyError(f"no level {index} in manifest")


def level_layout_for_source(source_width, source_height, manifest, index):
    from .layout import LevelLayout

    level = level_by_index(manifest, index)
    return LevelLayout(
        level["index"], level["width"], level["height"], level["tile_size"], level["overlap"]
    )
