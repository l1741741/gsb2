"""Per-patch fusion and blending.

Patches are processed strictly in the order given.  Each patch is solved
against the *current* base image, which is the previous patch's output when
two patches share a seam.

Coordinates inside this module are local to a solving window: the patch
footprint clipped to the canvas and grown by one pixel.  The growth guarantees
that a selection touching the footprint edge still has a known base pixel to
attach to.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

from .pngio import GrayImage, RGBImage
from .solvers import Component, find_components, solve_component

MODES = ("overlay", "illumination", "edge")
MODE_ALIASES = {
    "overlay": "overlay",
    "normal": "overlay",
    "transparent": "overlay",
    "illumination": "illumination",
    "poisson": "illumination",
    "seamless": "illumination",
    "edge": "edge",
    "mixed": "edge",
    "max-gradient": "edge",
    "maxgradient": "edge",
}
ALPHA_BINS = ((1, 63), (64, 127), (128, 191), (192, 254), (255, 255))
NEIGHBOURS = ((1, 0), (-1, 0), (0, 1), (0, -1))
SEAM_TOLERANCE = 4.0


def resolve_mode(name: str) -> str:
    key = name.strip().lower()
    if key not in MODE_ALIASES:
        raise ValueError(
            f"unknown fusion mode {name!r}; choose overlay, illumination or edge")
    return MODE_ALIASES[key]


@dataclass
class LayerSpec:
    patch_path: str
    mask_path: str
    offset: tuple[int, int]
    mode: str = "illumination"
    name: str = ""

    def label(self, index: int) -> str:
        return self.name or f"patch_{index + 1:02d}"


@dataclass
class PatchResult:
    image: RGBImage            # canvas after this patch was blended
    fused: RGBImage            # pre-mask fused values on the canvas
    alpha: GrayImage           # mask alpha placed on the canvas
    stats: dict
    seam_values: list[float] = field(default_factory=list)


def clamp_byte(value: float) -> int:
    if value <= 0.0:
        return 0
    if value >= 255.0:
        return 255
    return int(value + 0.5)


def blend(base: RGBImage, fused: RGBImage, alpha: GrayImage) -> bytes:
    """Blend ``fused`` over ``base`` using ``alpha`` as the fade weight.

    ``alpha == 0`` pixels are copied, not recomputed, so they stay
    byte-for-byte equal to the base.
    """
    result = bytearray(base.data)
    for pixel, a in enumerate(alpha.data):
        if a == 0:
            continue
        weight = a / 255.0
        offset = pixel * 3
        for channel in range(3):
            base_value = base.data[offset + channel]
            target = fused.data[offset + channel]
            value = base_value + weight * (target - base_value)
            result[offset + channel] = (
                255 if value >= 255.0
                else 0 if value <= 0.0
                else int(value + 0.5)
            )
    return bytes(result)


def _count_holes(inside: list[bool], width: int, height: int) -> int:
    """Count 4-connected zero regions fully enclosed by the selection."""
    total = width * height
    seen = bytearray(total)
    holes = 0
    for start in range(total):
        if inside[start] or seen[start]:
            continue
        stack = [start]
        seen[start] = 1
        touches_border = False
        while stack:
            index = stack.pop()
            x = index % width
            y = index // width
            if x == 0 or y == 0 or x == width - 1 or y == height - 1:
                touches_border = True
            for dx, dy in NEIGHBOURS:
                nx, ny = x + dx, y + dy
                if 0 <= nx < width and 0 <= ny < height:
                    neighbour = ny * width + nx
                    if not inside[neighbour] and not seen[neighbour]:
                        seen[neighbour] = 1
                        stack.append(neighbour)
        if not touches_border:
            holes += 1
    return holes


def _guidance(component: Component, inside: list[bool], width: int, height: int,
              src_r, src_g, src_b, base_r, base_g, base_b, mode: str):
    """Build the per-channel right-hand side for one component.

    The returned arrays are indexed by local window pixel; only the
    component's interior entries are filled.
    """
    total = width * height
    rhs_r = [0.0] * total
    rhs_g = [0.0] * total
    rhs_b = [0.0] * total
    for index in component.interior:
        x = index % width
        y = index // width
        sr = sg = sb = 0.0
        for dx, dy in NEIGHBOURS:
            nx, ny = x + dx, y + dy
            if not (0 <= nx < width and 0 <= ny < height):
                continue  # window edge: Neumann, no equation term
            neighbour = ny * width + nx
            if inside[neighbour]:
                # Both endpoints are unknowns: transplant the patch gradient
                # (illumination), or the stronger of the two gradients
                # (edge), measured in the p -> q direction.
                pr = src_r[index] - src_r[neighbour]
                pg = src_g[index] - src_g[neighbour]
                pb = src_b[index] - src_b[neighbour]
                if mode == "edge":
                    br = base_r[index] - base_r[neighbour]
                    bg = base_g[index] - base_g[neighbour]
                    bb = base_b[index] - base_b[neighbour]
                    if _energy(br, bg, bb) > _energy(pr, pg, pb):
                        pr, pg, pb = br, bg, bb
                sr += pr
                sg += pg
                sb += pb
            else:
                # Dirichlet pixel: its known base value enters the right-hand
                # side, so the selection boundary attaches to the base image.
                # Its gradient is not requested from the patch, which keeps
                # the edge continuous with the base rather than copying the
                # patch's texture step into the seam.
                sr += base_r[neighbour]
                sg += base_g[neighbour]
                sb += base_b[neighbour]
        rhs_r[index] = sr
        rhs_g[index] = sg
        rhs_b[index] = sb
    return rhs_r, rhs_g, rhs_b


def _energy(r: float, g: float, b: float) -> float:
    return r * r + g * g + b * b


def composite_patch(base: RGBImage, patch: RGBImage, mask: GrayImage,
                    offset: tuple[int, int], mode: str = "illumination") -> PatchResult:
    mode = resolve_mode(mode)
    if patch.width != mask.width or patch.height != mask.height:
        raise ValueError(
            "patch and mask must have the same dimensions "
            f"(patch {patch.width}x{patch.height}, mask {mask.width}x{mask.height})")
    if not isinstance(offset, tuple) or len(offset) != 2:
        raise ValueError("offset must be an (x, y) pair")
    for value in offset:
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValueError(
                f"offset must be integer pixel coordinates, got {value!r}")
    ox, oy = offset
    canvas_width, canvas_height = base.width, base.height
    patch_width, patch_height = patch.width, patch.height

    selected_total = sum(1 for value in mask.data if value > 0)
    patch_pixels_total = patch_width * patch_height

    cx0, cy0 = max(0, ox), max(0, oy)
    cx1, cy1 = min(canvas_width, ox + patch_width), min(canvas_height, oy + patch_height)
    if cx0 >= cx1 or cy0 >= cy1:
        return _empty_result(base, mode, patch_pixels_total, selected_total, ox, oy)

    wx0, wy0 = max(0, cx0 - 1), max(0, cy0 - 1)
    wx1, wy1 = min(canvas_width, cx1 + 1), min(canvas_height, cy1 + 1)
    window_width, window_height = wx1 - wx0, wy1 - wy0
    total = window_width * window_height

    alpha = [0] * total
    src_r = [-1] * total
    src_g = [-1] * total
    src_b = [-1] * total
    base_r = [0] * total
    base_g = [0] * total
    base_b = [0] * total
    for ly in range(window_height):
        gy = wy0 + ly
        base_row = gy * canvas_width * 3
        for lx in range(window_width):
            gx = wx0 + lx
            index = ly * window_width + lx
            offset_byte = base_row + gx * 3
            base_r[index] = base.data[offset_byte]
            base_g[index] = base.data[offset_byte + 1]
            base_b[index] = base.data[offset_byte + 2]
            px, py = gx - ox, gy - oy
            if 0 <= px < patch_width and 0 <= py < patch_height:
                patch_offset = (py * patch_width + px) * 3
                mask_offset = py * patch_width + px
                src_r[index] = patch.data[patch_offset]
                src_g[index] = patch.data[patch_offset + 1]
                src_b[index] = patch.data[patch_offset + 2]
                alpha[index] = mask.data[mask_offset]

    inside = [value > 0 for value in alpha]
    components = find_components(inside, window_width, window_height)
    holes = _count_holes(inside, window_width, window_height)

    fused_r = list(base_r)
    fused_g = list(base_g)
    fused_b = list(base_b)
    iterations = 0
    notes: list[str] = []
    for component in components:
        if mode == "overlay":
            for index in component.interior:
                fused_r[index] = src_r[index]
                fused_g[index] = src_g[index]
                fused_b[index] = src_b[index]
            if len(component.interior) == 1:
                notes.append(
                    "single-pixel selection: overlay copies the mask-weighted "
                    "patch pixel directly")
            continue
        anchored = not component.boundary
        if anchored:
            notes.append(
                "selection reaches every canvas edge: solved as a pure "
                "Neumann problem, weakly anchored to the base mean tone")
        if len(component.interior) == 1:
            notes.append(
                "single-pixel selection: no interior gradient to transplant, "
                "so the fused value is the average of its base neighbours")
        rhs_r, rhs_g, rhs_b = _guidance(
            component, inside, window_width, window_height,
            src_r, src_g, src_b, base_r, base_g, base_b, mode)
        initial_r = [float(value) for value in base_r]
        initial_g = [float(value) for value in base_g]
        initial_b = [float(value) for value in base_b]
        for rhs, fused_array, initial in (
                (rhs_r, fused_r, initial_r),
                (rhs_g, fused_g, initial_g),
                (rhs_b, fused_b, initial_b)):
            values, solve_stats = solve_component(
                window_width, window_height, component,
                right_hand_side=rhs, initial=initial, anchor=anchored)
            for row, index in enumerate(component.interior):
                fused_array[index] = values[row]
            iterations += solve_stats.iterations

    fused_bytes = bytearray(base.data)
    for ly in range(window_height):
        gy = wy0 + ly
        row = gy * canvas_width * 3
        for lx in range(window_width):
            gx = wx0 + lx
            index = ly * window_width + lx
            if alpha[index] == 0:
                continue
            offset_byte = row + gx * 3
            fused_bytes[offset_byte] = clamp_byte(fused_r[index])
            fused_bytes[offset_byte + 1] = clamp_byte(fused_g[index])
            fused_bytes[offset_byte + 2] = clamp_byte(fused_b[index])
    fused = RGBImage(canvas_width, canvas_height, bytes(fused_bytes))

    alpha_canvas = bytearray(canvas_width * canvas_height)
    for ly in range(window_height):
        gy = wy0 + ly
        row = gy * canvas_width
        for lx in range(window_width):
            gx = wx0 + lx
            index = ly * window_width + lx
            if alpha[index]:
                alpha_canvas[row + gx] = alpha[index]
    alpha_image = GrayImage(canvas_width, canvas_height, bytes(alpha_canvas))

    result_bytes = blend(base, fused, alpha_image)
    result = RGBImage(canvas_width, canvas_height, result_bytes)

    # Seam error compares the final pixel just inside the selection with the
    # unchanged pixel just outside it.  It is reported twice:
    #
    # * ``seam_error`` covers every selection boundary edge;
    # * ``seam_error_sharp`` keeps only edges where the step is materially
    #   larger than the base's own step at that pair.  The report's sample has
    #   a base line crossing the selection, and that line is correctly kept by
    #   the edge mode; charging it to the seam would otherwise make the
    #   edge-preserving mode look worse than the mode that erases the line.
    #   The sharp score isolates genuine newly introduced steps.
    seam_values: list[float] = []
    sharp_seam_values: list[float] = []
    for component in components:
        for index in component.interior:
            x = index % window_width
            y = index // window_width
            for dx, dy in NEIGHBOURS:
                nx, ny = x + dx, y + dy
                if not (0 <= nx < window_width and 0 <= ny < window_height):
                    continue
                neighbour = ny * window_width + nx
                if inside[neighbour]:
                    continue
                here = ((wy0 + y) * canvas_width + wx0 + x) * 3
                there = ((wy0 + ny) * canvas_width + wx0 + nx) * 3
                difference = (
                    abs(result_bytes[here] - result_bytes[there])
                    + abs(result_bytes[here + 1] - result_bytes[there + 1])
                    + abs(result_bytes[here + 2] - result_bytes[there + 2])
                ) / 3.0
                seam_values.append(difference)
                base_step = (
                    abs(base.data[here] - base.data[there])
                    + abs(base.data[here + 1] - base.data[there + 1])
                    + abs(base.data[here + 2] - base.data[there + 2])
                ) / 3.0
                if difference > base_step + SEAM_TOLERANCE:
                    sharp_seam_values.append(difference)

    seam_stats = _seam_summary(seam_values)
    sharp_seam_stats = _seam_summary(sharp_seam_values)

    # Fade verification: every changed pixel must equal the alpha-weighted
    # blend of base and fused, so a fade band can be re-checked against the
    # mask value.  Alpha-0 pixels must not change at all.
    alpha_bins = [
        {"pixels": 0, "sum_alpha": 0, "sum_abs_change": 0.0, "max_deviation": 0.0}
        for _ in ALPHA_BINS
    ]
    outside_modified = 0
    outside_max_delta = 0
    for pixel, a in enumerate(alpha_canvas):
        offset_byte = pixel * 3
        if a == 0:
            if (result_bytes[offset_byte] != base.data[offset_byte]
                    or result_bytes[offset_byte + 1] != base.data[offset_byte + 1]
                    or result_bytes[offset_byte + 2] != base.data[offset_byte + 2]):
                outside_modified += 1
                outside_max_delta = max(
                    outside_max_delta,
                    abs(result_bytes[offset_byte] - base.data[offset_byte]),
                    abs(result_bytes[offset_byte + 1] - base.data[offset_byte + 1]),
                    abs(result_bytes[offset_byte + 2] - base.data[offset_byte + 2]),
                )
            continue
        weight = a / 255.0
        change = 0.0
        deviation = 0.0
        for channel in range(3):
            target = fused.data[offset_byte + channel]
            base_value = base.data[offset_byte + channel]
            ideal = base_value + weight * (target - base_value)
            change += abs(result_bytes[offset_byte + channel] - base_value)
            deviation = max(deviation, abs(result_bytes[offset_byte + channel] - ideal))
        for slot, (low, high) in enumerate(ALPHA_BINS):
            if low <= a <= high:
                entry = alpha_bins[slot]
                entry["pixels"] += 1
                entry["sum_alpha"] += a
                entry["sum_abs_change"] += change
                entry["max_deviation"] = max(entry["max_deviation"], deviation)
                break

    selected_inside = sum(1 for value in alpha if value > 0)
    patch_inside = (cx1 - cx0) * (cy1 - cy0)
    coverage = {
        "patch_pixels": patch_pixels_total,
        "patch_pixels_inside_canvas": patch_inside,
        "patch_pixels_outside_canvas": patch_pixels_total - patch_inside,
        "selected_pixels_total": selected_total,
        "selected_pixels_inside_canvas": selected_inside,
        "selected_pixels_outside_canvas": selected_total - selected_inside,
    }
    if coverage["patch_pixels_outside_canvas"]:
        notes.append(
            f"{coverage['patch_pixels_outside_canvas']} patch pixels fall outside "
            "the canvas and are ignored; the canvas edge uses a no-flux condition")
    if holes:
        notes.append(f"{holes} enclosed zero-filled hole(s) are left untouched")

    bins = []
    for slot, (low, high) in enumerate(ALPHA_BINS):
        entry = alpha_bins[slot]
        count = entry["pixels"]
        bins.append({
            "min_alpha": low,
            "max_alpha": high,
            "pixels": count,
            "mean_alpha": (entry["sum_alpha"] / count) if count else None,
            "mean_abs_change_from_base": (
                entry["sum_abs_change"] / (count * 3)) if count else None,
            "max_deviation_from_expected_blend": (
                entry["max_deviation"] if count else None),
        })

    stats = {
        "mode": mode,
        "intersection": {
            "x": cx0, "y": cy0, "width": cx1 - cx0, "height": cy1 - cy0,
        },
        "coverage": coverage,
        "regions": len(components),
        "holes": holes,
        "boundary_edges": len(seam_values),
        "solve_iterations": iterations,
        "seam_error": seam_stats,
        "seam_error_sharp": sharp_seam_stats,
        "alpha_bands": bins,
        "outside_mask_pixels_modified": outside_modified,
        "outside_mask_max_delta": outside_max_delta,
        "notes": notes,
    }
    return PatchResult(image=result, fused=fused, alpha=alpha_image,
                       stats=stats, seam_values=seam_values)


def _seam_summary(values: list[float]) -> dict:
    if not values:
        return {"edges": 0, "mean_abs": None, "max_abs": None, "rms": None}
    total = sum(values)
    squared = sum(value * value for value in values)
    return {
        "edges": len(values),
        "mean_abs": total / len(values),
        "max_abs": max(values),
        "rms": math.sqrt(squared / len(values)),
    }


def _empty_result(base: RGBImage, mode: str, patch_pixels_total: int,
                  selected_total: int, ox: int, oy: int) -> PatchResult:
    height = base.height
    width = base.width
    stats = {
        "mode": mode,
        "intersection": None,
        "coverage": {
            "patch_pixels": patch_pixels_total,
            "patch_pixels_inside_canvas": 0,
            "patch_pixels_outside_canvas": patch_pixels_total,
            "selected_pixels_total": selected_total,
            "selected_pixels_inside_canvas": 0,
            "selected_pixels_outside_canvas": selected_total,
        },
        "regions": 0,
        "holes": 0,
        "boundary_edges": 0,
        "solve_iterations": 0,
        "seam_error": _seam_summary([]),
        "seam_error_sharp": _seam_summary([]),
        "alpha_bands": [],
        "outside_mask_pixels_modified": 0,
        "outside_mask_max_delta": 0,
        "notes": [
            f"patch offset ({ox}, {oy}) places the entire patch outside the "
            f"{width}x{height} canvas; the base is returned unchanged"],
    }
    empty_alpha = GrayImage(width, height, bytes(width * height))
    return PatchResult(image=base, fused=base, alpha=empty_alpha,
                       stats=stats, seam_values=[])
