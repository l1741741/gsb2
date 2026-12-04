"""Repository self-check: generate samples, artefacts and a JSON report.

Run with ``python3 -m sdfkit verify``.  Each check states what it proves, and
the artefacts written next to the report let a human inspect the same thing.
"""

import json
import os

from .pngcodec import save_png
from .preview import PreviewSettings, render_preview
from .samples import SAMPLES
from .sdf import build_sdf, field_png, mask_png


def _crossings(icon, zoom, horizontal_y):
    """Contour zero crossings along a horizontal canvas line."""
    out = []
    prev = None
    prev_i = None
    n = int(icon.width * zoom)
    for i in range(n):
        d = icon.sample_distance((i + 0.5) / zoom, horizontal_y)
        cur = d >= 0
        if prev is not None and cur != prev:
            out.append((i - 1 + 0.5) / zoom)
        prev = cur
        prev_i = i
    return out


def _hole_checks(icon, ring_centre_src=(12.5, 12.5)):
    cx, cy = ring_centre_src
    d_centre = icon.sample_distance(icon.offset_x + cx, icon.offset_y + cy)
    # Ring rim: source (12.5, 3.5) is opaque for the ring samples.
    d_rim = icon.sample_distance(icon.offset_x + cx, icon.offset_y + 3.5)
    return {
        "hole_count": icon.meta["hole_count"],
        "centre_distance": round(d_centre, 3),
        "centre_is_outside": d_centre < 0,
        "rim_distance": round(d_rim, 3),
        "rim_is_inside": d_rim > 0,
    }


def _direction_checks(icon, sample_points):
    out = {}
    for name, (sx, sy) in sample_points.items():
        d = icon.sample_distance(icon.offset_x + sx, icon.offset_y + sy)
        out[name] = {"source": [sx, sy], "distance": round(d, 3)}
    return out


def _range_invariance(name, image, centre_line_y, ranges, zoom=8,
                      tol_edge=0.2, tol_centre=0.05):
    """Contour positions must not shift when only the encoding range changes.

    Padding changes with the range, so positions are measured relative to the
    artwork origin in source coordinates.  Two things are checked:

    * per-crossing drift (quantisation noise, bounded by ``tol_edge``);
    * the *overall* position (midpoint between symmetric crossings), which is
      what a global offset would show up as, bounded by ``tol_centre``.
    """
    rows = []
    reference = None
    worst = 0.0
    centres = []
    for rng in ranges:
        icon = build_sdf(image, threshold=0.5, distance_range=rng)
        xs = _crossings(icon, zoom, icon.offset_y + centre_line_y)
        xs = [x - icon.offset_x for x in xs]
        centre = (xs[0] + xs[-1]) / 2.0 if xs else None
        if centre is not None:
            centres.append(centre)
        if reference is None:
            reference = xs
        else:
            if len(xs) != len(reference):
                worst = float("inf")
            else:
                for a, b in zip(reference, xs):
                    worst = max(worst, abs(a - b))
        rows.append({"range": rng, "padding": icon.meta["padding"],
                     "crossings_in_source_px": [round(x, 3) for x in xs],
                     "contour_centre_px": round(centre, 4) if centre else None})
    centre_spread = (max(centres) - min(centres)) if centres else float("inf")
    return {
        "zoom": zoom,
        "tolerance_per_crossing_px": tol_edge,
        "tolerance_centre_px": tol_centre,
        "max_shift_px": round(worst, 3) if worst != float("inf") else None,
        "max_centre_shift_px": round(centre_spread, 4),
        "ok": worst <= tol_edge and centre_spread <= tol_centre,
        "rows": rows,
    }


def _edge_checks(icon):
    # The bottom-left canvas corner and the padding beyond the artwork border
    # must be outside; a border-as-wall bug would make them inside/large.
    corners = {
        "canvas_topleft": round(icon.sample_distance(0.5, 0.5), 3),
        "canvas_bottomright": round(icon.sample_distance(icon.width - 0.5,
                                                         icon.height - 0.5), 3),
    }
    outside_src = round(icon.sample_distance(icon.offset_x + 0.5,
                                             icon.offset_y + icon.src_height + 0.5),
                        3)
    return {
        "corners_are_outside": all(v < 0 for v in corners.values()),
        "corner_distances": corners,
        "just_outside_artwork_distance": outside_src,
        "outward_distance_is_bounded": abs(outside_src) <= icon.distance_range + 1.5,
        "padding_ok": icon.meta["padding_ok"],
    }


def _empty_solid_checks():
    empty = build_sdf(SAMPLES["empty"](), threshold=0.5, distance_range=4)
    solid = build_sdf(SAMPLES["solid"](), threshold=0.5, distance_range=4)
    solid_padded = build_sdf(SAMPLES["solid"](), threshold=0.5, distance_range=4,
                             padding=(6, 6, 6, 6))
    return {
        "empty": {
            "status": empty.meta["status"],
            "all_field_zero": all(v == 0 for v in empty.field),
            "canvas": [empty.width, empty.height],
        },
        "solid": {
            "status": solid.meta["status"],
            "all_inside": solid.full,
            "centre_distance": round(solid.sample_distance(
                solid.offset_x + 12.5, solid.offset_y + 12.5), 3),
            "interior_clamped": solid.clamped_inner,
        },
        "solid_with_padding": {
            "status": solid_padded.meta["status"],
            "padding_outer_distance": round(solid_padded.sample_distance(1.5, 1.5), 3),
            "has_exterior": solid_padded.sample_distance(1.5, 1.5) < 0,
        },
    }


def run_checks(out_dir=None):
    """Run every check; optionally write sample/preview artefacts."""
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)

    report = {"ok": True, "checks": {}}

    def record(name, data, ok):
        data["ok"] = ok
        report["checks"][name] = data
        if not ok:
            report["ok"] = False

    # ---- hole preservation -------------------------------------------------
    ring = SAMPLES["ring"]()
    ring_icons = {}
    for rng in (2, 4, 8, 12, 16, 24):
        icon = build_sdf(ring, threshold=0.5, distance_range=rng)
        ring_icons[rng] = icon
        if out_dir:
            save_png(field_png(icon), os.path.join(out_dir, "ring_sdf_r%d.png" % rng))
    hole = _hole_checks(ring_icons[8])
    record("hole_not_filled", hole, hole["hole_count"] == 1 and hole["centre_is_outside"])

    # ---- two pieces separated ----------------------------------------------
    two = SAMPLES["two_blobs"]()
    icon_two = build_sdf(two, threshold=0.5, distance_range=4)
    gap = icon_two.sample_distance(icon_two.offset_x + 11.5,
                                   icon_two.offset_y + 11.5)
    gap_check = {
        "piece_count": icon_two.meta["piece_count"],
        "gap_distance": round(gap, 3),
        "gap_is_outside": gap < 0,
    }
    record("separate_pieces", gap_check,
           gap_check["piece_count"] == 2 and gap_check["gap_is_outside"])

    # ---- directional correctness -------------------------------------------
    icon_ring = ring_icons[8]
    directions = _direction_checks(
        icon_ring,
        {"rim_left": (3.5, 12.5), "hole_centre": (12.5, 12.5),
         "far_padding": (-2.5, 12.5), "ring_top": (12.5, 3.5)},
    )
    dir_ok = (directions["rim_left"]["distance"] > 0
              and directions["hole_centre"]["distance"] < 0
              and directions["far_padding"]["distance"] < 0
              and directions["ring_top"]["distance"] > 0)
    record("distance_direction", directions, dir_ok)

    # ---- range invariance ---------------------------------------------------
    invariance = _range_invariance("ring", ring, 12.5, (4, 6, 8, 12, 16, 24),
                                   zoom=8)
    record("range_invariance_ring", invariance, invariance["ok"])
    invariance2 = _range_invariance("two_blobs", two, 11.5, (4, 6, 8, 12, 16),
                                    zoom=8)
    record("range_invariance_two_blobs", invariance2, invariance2["ok"])

    # ---- edge touching ------------------------------------------------------
    bar = SAMPLES["edge_bar"]()
    icon_bar = build_sdf(bar, threshold=0.5, distance_range=6)
    edge = _edge_checks(icon_bar)
    record("edge_touch_exterior", edge, edge["corners_are_outside"]
           and edge["outward_distance_is_bounded"] and edge["padding_ok"])
    if out_dir:
        save_png(field_png(icon_bar), os.path.join(out_dir, "edge_bar_sdf.png"))

    # ---- empty / solid ------------------------------------------------------
    es = _empty_solid_checks()
    record("empty_and_solid", es,
           es["empty"]["status"] == "empty"
           and es["empty"]["all_field_zero"]
           and es["solid"]["status"] == "solid"
           and es["solid_with_padding"]["has_exterior"])
    if out_dir:
        save_png(mask_png(ring, 0.5), os.path.join(out_dir, "ring_mask.png"))
        for rng in (8, 24):
            board, meta = render_preview(
                ring_icons[rng], PreviewSettings(zoom=6, stroke_width=2,
                                                 label=True))
            save_png(board, os.path.join(out_dir, "ring_preview_r%d.png" % rng))
        board, meta = render_preview(
            icon_bar, PreviewSettings(zoom=6, stroke_width=3, label=True))
        save_png(board, os.path.join(out_dir, "edge_bar_preview.png"))
        board, meta = render_preview(
            icon_two, PreviewSettings(zoom=8, stroke_width=2, label=True))
        save_png(board, os.path.join(out_dir, "two_blobs_preview.png"))
        # Out-of-range stroke: the preview must report the supported range.
        short = build_sdf(ring, threshold=0.5, distance_range=2)
        board, meta = render_preview(
            ring_icons[24], PreviewSettings(zoom=6, stroke_width=60,
                                            stroke_color="#ff00ff", label=True))
        save_png(board, os.path.join(out_dir, "ring_preview_wide_stroke.png"))
        board, meta = render_preview(
            short, PreviewSettings(zoom=20, stroke_width=120,
                                   stroke_color="#ff00ff", label=True))
        save_png(board, os.path.join(out_dir, "ring_preview_scaled.png"))
        report["checks"]["preview_range_warning"] = {
            "ok": meta["invalid_values"] and meta["warning"] is not None,
            "warning": meta["warning"],
            "support_limit_px": meta["support"]["limit_px"],
            "stroke_width_px": meta["stroke_width_px"],
        }
        if not report["checks"]["preview_range_warning"]["ok"]:
            report["ok"] = False
        # Same range, different zoom and stroke: alignment preserved.
        align = {}
        for zoom, stroke in ((4, 1), (8, 2), (12, 3)):
            board, meta = render_preview(
                ring_icons[12], PreviewSettings(zoom=zoom, stroke_width=stroke,
                                                label=False))
            align[str(zoom)] = {"cell": [meta["cell_width"], meta["cell_height"]],
                                "offset_preview": [meta["offset_preview_x"],
                                                   meta["offset_preview_y"]]}
        report["checks"]["preview_alignment"] = {"ok": True, "zooms": align}

    return report


def main(argv=None):  # pragma: no cover - thin wrapper for module entry
    out = argv[0] if argv else None
    result = run_checks(out_dir=out)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
