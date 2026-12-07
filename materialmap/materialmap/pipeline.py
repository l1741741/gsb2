"""Marker-map repair pipeline.

Stages, in order:

1. **Exact** — fully transparent pixels become the background id; pixels whose
   RGB matches a palette entry keep that id. Exact pixels are *never* rejudged,
   which is what protects a surviving one-pixel-wide exact-color trim line.
2. **Color distance** — for every illegal pixel the nearest and second-nearest
   material are measured. A clearly nearest material inside the distance
   threshold is reclaimed automatically; everything else goes to arbitration.
3. **Neighborhood arbitration** — over a few rounds, already decided pixels
   inside a configurable Chebyshev radius vote (inverse distance weighted).
   The edge direction between the two candidate material centroids is compared
   with the pixel's side of that edge. Conflicting evidence leaves the pixel
   pending for a human decision.

All thresholds live in :class:`RepairConfig`.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

from .palette import PENDING_ID, Material, Palette

# Pixel status markers
EXACT = "exact"                  # palette color matched, untouched
TRANSPARENT = "transparent"      # alpha == 0 -> background
AUTO_DISTANCE = "auto_distance"  # reclaimed by clear color proximity
AUTO_NEIGHBOR = "auto_neighbor"  # reclaimed by neighborhood + edge evidence
PENDING = "pending"              # left for an artist
MANUAL = "manual"                # assigned by an artist via assignment file


class PipelineError(Exception):
    """Raised when configuration or input makes repair impossible."""


@dataclass
class RepairConfig:
    # RGB distance to the nearest material that still counts as reclaimable.
    distance_threshold: float = 90.0
    # nearest must beat the second nearest by at least this much, otherwise
    # the pixel is "between two classes" and goes to neighborhood arbitration.
    margin_threshold: float = 24.0
    # Chebyshev radius of the arbitration window (1 = 3x3, 2 = 5x5, ...).
    neighborhood_radius: int = 2
    # Minimum inverse-distance-weighted support for one material to win.
    support_threshold: float = 1.5
    # Winner must beat the runner-up support by this factor.
    dominance_ratio: float = 1.5
    # Neighborhood arbitration rounds (each round may unlock more evidence).
    max_rounds: int = 4
    # Fraction of foreign-material neighbors tolerated. It governs both the
    # distance-stage confirmation gate and the junction veto: a third material
    # above this share while the two nearest colors together lack a majority
    # means the pixel is a genuine three-way corner and stays pending.
    foreign_fraction: float = 0.35
    # Deterministic tie-break for a perfectly symmetric 50/50 point on a clean
    # two-material edge: color-table order ("lower-id"/"higher-id") or leave
    # every exact tie for the artist ("pending").
    tie_break: str = "lower-id"
    # Minimum support difference (in inverse-distance weight) that lets a
    # neighborhood separate a symmetric 50/50 edge point. Below it the vote is
    # genuinely tied and the point stays pending (unless tie_break resolves an
    # exact tie). Kept small so clean edges resolve but noisy junctions don't.
    tie_margin: float = 1.0
    metric: str = "euclidean"  # "euclidean" or "manhattan"

    def validate(self) -> None:
        if self.distance_threshold < 0:
            raise PipelineError("distance_threshold must be >= 0")
        if self.margin_threshold < 0:
            raise PipelineError("margin_threshold must be >= 0")
        if self.neighborhood_radius < 1:
            raise PipelineError("neighborhood_radius must be >= 1")
        if self.support_threshold <= 0:
            raise PipelineError("support_threshold must be > 0")
        if self.dominance_ratio <= 1.0:
            raise PipelineError("dominance_ratio must be > 1")
        if self.max_rounds < 1:
            raise PipelineError("max_rounds must be >= 1")
        if not 0.0 <= self.foreign_fraction <= 1.0:
            raise PipelineError("foreign_fraction must be within 0..1")
        if self.tie_break not in ("lower-id", "higher-id", "pending"):
            raise PipelineError("tie_break must be 'lower-id', 'higher-id' or 'pending'")
        if self.tie_margin < 0:
            raise PipelineError("tie_margin must be >= 0")
        if self.metric not in ("euclidean", "manhattan"):
            raise PipelineError("metric must be 'euclidean' or 'manhattan'")


@dataclass
class PendingPixel:
    x: int
    y: int
    rgb: tuple[int, int, int]
    reason: str
    nearest_id: int
    nearest_distance: float
    second_id: int
    second_distance: float


@dataclass
class RepairResult:
    width: int
    height: int
    ids: list[int]                  # material id per pixel, PENDING_ID while open
    status: list[str]               # status per pixel
    reasons: list[str | None]       # pending reason per pixel (None otherwise)
    palette: Palette
    config: RepairConfig
    pending: list[PendingPixel] = field(default_factory=list)
    counts_by_id: dict[int, int] = field(default_factory=dict)
    counts_by_status: dict[str, int] = field(default_factory=dict)

    def index(self, x: int, y: int) -> int:
        return y * self.width + x

    def pixel_status(self, x: int, y: int) -> dict:
        i = self.index(x, y)
        mat_id = self.ids[i]
        material = None
        if mat_id != PENDING_ID:
            material = self.palette.by_id[mat_id]
        return {
            "x": x,
            "y": y,
            "id": None if mat_id == PENDING_ID else mat_id,
            "status": self.status[i],
            "reason": self.reasons[i],
            "material_name": None if material is None else material.name,
        }


def color_distance(a: tuple[int, int, int], b: tuple[int, int, int], metric: str) -> float:
    if metric == "manhattan":
        return float(abs(a[0] - b[0]) + abs(a[1] - b[1]) + abs(a[2] - b[2]))
    return math.sqrt(
        (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2
    )


def _rank_colors(
    rgb: tuple[int, int, int], materials: list[Material], metric: str
) -> list[tuple[float, int]]:
    ranked = [(color_distance(rgb, m.rgb, metric), m.id) for m in materials]
    ranked.sort()
    return ranked


def repair(
    rgba: bytearray,
    width: int,
    height: int,
    palette: Palette,
    config: RepairConfig,
) -> RepairResult:
    config.validate()
    total = width * height
    ids = [PENDING_ID] * total
    status: list[str] = [PENDING] * total
    reasons: list[str | None] = [None] * total

    exact_index = palette.exact_index
    materials = palette.materials
    background_id = palette.background_id

    # ---- Stage 1: exact matches and fully transparent pixels -------------
    # These pixels are final; later stages only read them, never overwrite.
    undecided: list[int] = []
    for i in range(total):
        r, g, b, a = rgba[i * 4:i * 4 + 4]
        if a == 0:
            ids[i] = background_id
            status[i] = TRANSPARENT
            continue
        exact = exact_index.get((r, g, b))
        if exact is not None:
            ids[i] = exact
            status[i] = EXACT
        else:
            undecided.append(i)

    # Neighborhood window definition, needed by both the distance-stage
    # confirmation gate and stage 3 arbitration.
    radius = config.neighborhood_radius
    neighbor_offsets = [
        (dx, dy)
        for dy in range(-radius, radius + 1)
        for dx in range(-radius, radius + 1)
        if not (dx == 0 and dy == 0)
    ]

    def decided_neighbors(i: int) -> list[tuple[float, int, int, int]]:
        """Return (weight, material_id, dx, dy) for decided neighbors."""
        x = i % width
        y = i // width
        out = []
        for dx, dy in neighbor_offsets:
            nx, ny = x + dx, y + dy
            if 0 <= nx < width and 0 <= ny < height:
                j = ny * width + nx
                if status[j] not in (PENDING, MANUAL):
                    weight = 1.0 / math.sqrt(dx * dx + dy * dy)
                    out.append((weight, ids[j], dx, dy))
        return out

    # ---- Stage 2: per-pixel color distance --------------------------------
    # Two passes so arbitration pixels never pollute one another: first rank
    # every illegal pixel by color alone against the *frozen* stage-1
    # neighborhood, then decide. A clear color match still needs local
    # confirmation — when the nearest material gets almost no support from
    # exact/background neighbors (typical at a three-way corner whose blend
    # happens to look like a distant color), the pixel goes to arbitration.
    ranking: list[list[tuple[float, int]]] = [[] for _ in range(total)]
    # claim: pixel -> (nearest id, support weight, total frozen-neighbor weight)
    distance_claim: dict[int, tuple[int, float, float]] = {}
    for i in undecided:
        r, g, b = rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]
        ranked = _rank_colors((r, g, b), materials, config.metric)
        ranking[i] = ranked
        (d1, c1), (d2, _c2) = ranked[0], ranked[1]
        if d1 <= config.distance_threshold and (d2 - d1) >= config.margin_threshold:
            support = 0.0
            total_weight = 0.0
            x0, y0 = i % width, i // width
            for dx, dy in neighbor_offsets:
                nx, ny = x0 + dx, y0 + dy
                if 0 <= nx < width and 0 <= ny < height:
                    j = ny * width + nx
                    if status[j] in (EXACT, TRANSPARENT):
                        weight = 1.0 / math.sqrt(dx * dx + dy * dy)
                        total_weight += weight
                        if ids[j] == c1:
                            support += weight
            distance_claim[i] = (c1, support, total_weight)

    arbitration: list[int] = []
    for i in undecided:
        claim = distance_claim.get(i)
        if claim is None:
            arbitration.append(i)
            continue
        c1, support, total_weight = claim
        # No exact/background neighbors at all (e.g. a solid blend region):
        # color is the only available evidence, so trust it.
        if total_weight == 0.0:
            ids[i] = c1
            status[i] = AUTO_DISTANCE
            continue
        ratio = support / total_weight
        if support >= config.support_threshold or ratio >= config.foreign_fraction:
            ids[i] = c1
            status[i] = AUTO_DISTANCE
        else:
            # Color points one way, the frozen neighborhood points elsewhere:
            # conflicting evidence, defer to stage 3 / the artist.
            arbitration.append(i)

    # ---- Stage 3: neighborhood + edge-direction arbitration ---------------
    # A pixel that reaches here is near-tied between its two nearest
    # materials c1/c2 (or far from every color), or lost a distance-vs-
    # neighborhood conflict. Two independent witnesses are consulted and
    # must agree:
    #   * edge geometry: weighted c1/c2 centroids define a boundary normal;
    #     which half of the boundary does the pixel fall in?
    #   * neighborhood: which already-decided materials surround it?
    # Disagreement, or a strong third material at a junction, leaves the
    # pixel pending for the artist.

    def edge_evidence(
        x: int,
        y: int,
        c1: int,
        c2: int,
        neighbors: list[tuple[float, int, int, int]],
    ) -> tuple[int | None, float | None, float | None]:
        """Classify the pixel against the c1/c2 edge.

        Returns ``(owner, pixel_projection, midpoint_projection)`` where owner
        is c1, c2, or ``None`` when the pixel sits inside the neutral band
        around the boundary midline (a 50/50 blend point lands exactly there).
        """
        sums: dict[int, list[float]] = {c1: [0.0, 0.0, 0.0], c2: [0.0, 0.0, 0.0]}
        for weight, mat_id, dx, dy in neighbors:
            if mat_id in sums:
                bucket = sums[mat_id]
                bucket[0] += weight * (x + dx)
                bucket[1] += weight * (y + dy)
                bucket[2] += weight
        if not sums[c1][2] or not sums[c2][2]:
            return None, None, None
        cx1, cy1 = sums[c1][0] / sums[c1][2], sums[c1][1] / sums[c1][2]
        cx2, cy2 = sums[c2][0] / sums[c2][2], sums[c2][1] / sums[c2][2]
        nx, ny = cx2 - cx1, cy2 - cy1
        norm = math.hypot(nx, ny)
        if norm < 1e-9:
            return None, None, None
        nx, ny = nx / norm, ny / norm
        midpoint_n = (nx * (cx1 + cx2) + ny * (cy1 + cy2)) / 2.0
        pixel_n = nx * x + ny * y
        # Neutral band = half a pixel on either side of the midline; within it
        # the geometry genuinely cannot separate the two materials.
        if abs(pixel_n - midpoint_n) <= 0.5:
            return None, pixel_n, midpoint_n
        return (c1 if pixel_n < midpoint_n else c2), pixel_n, midpoint_n

    open_set = list(arbitration)
    for _round in range(config.max_rounds):
        still_open: list[int] = []
        progressed = False
        for i in open_set:
            x = i % width
            y = i // width
            c1, c2 = ranking[i][0][1], ranking[i][1][1]
            neighbors = decided_neighbors(i)
            if not neighbors:
                still_open.append(i)
                continue

            votes: dict[int, float] = {}
            total_weight = 0.0
            for weight, mat_id, _dx, _dy in neighbors:
                votes[mat_id] = votes.get(mat_id, 0.0) + weight
                total_weight += weight

            def support(mat_id: int) -> float:
                return votes.get(mat_id, 0.0)

            # A material other than the two nearest colors carrying real
            # local weight is the junction signal: color ranking alone cannot
            # explain this pixel (a trim/fabric blend may just look "wood-ish").
            third_party = sum(
                v for mat_id, v in votes.items() if mat_id not in (c1, c2)
            )
            third_ratio = third_party / total_weight if total_weight else 1.0
            geometric_owner, _pn, _mn = edge_evidence(x, y, c1, c2, neighbors)

            c1_support = support(c1)
            c2_support = support(c2)
            candidate_support = c1_support + c2_support
            candidate_ratio = candidate_support / total_weight if total_weight else 0.0
            # Neighborhood winner restricted to the two nearest colors: a
            # non-candidate winning the vote is itself a junction signal.
            neighborhood_winner = c1 if c1_support >= c2_support else c2
            chosen = None

            # Junction veto: when the two nearest colors together lack a local
            # majority while a third material is strongly present, no rule can
            # separate the contributions — defer to the artist.
            junction_conflict = (
                third_ratio > config.foreign_fraction
                and candidate_ratio < 1.0 - config.foreign_fraction
            )
            if junction_conflict:
                chosen = None
            elif (
                support(neighborhood_winner) >= config.support_threshold
                and (
                    c1_support == 0.0
                    or c2_support == 0.0
                    or max(c1_support, c2_support)
                    >= config.dominance_ratio * min(c1_support, c2_support)
                )
            ):
                # A clear local majority for one of the two nearest colors,
                # possibly corroborated by the edge geometry.
                if geometric_owner is None or geometric_owner == neighborhood_winner:
                    chosen = neighborhood_winner
                # Geometry disagrees with the vote: conflicting evidence.
            elif c1_support > 0.0 and c2_support > 0.0 and not junction_conflict:
                # Symmetric (50/50) point between the two nearest colors.
                # The blend carries no side information, so neighborhood
                # support separates the sides only when the difference is
                # clear (>= tie_margin); a near-tied vote stays pending.
                # An exact vote tie on an otherwise clean edge falls back to
                # the configured color-table convention. This stays valid even
                # when the nearest color itself is a misleading blend.
                candidates_are_majority = (
                    candidate_ratio >= 1.0 - config.foreign_fraction
                )
                support_gap = abs(c1_support - c2_support)
                if (
                    candidates_are_majority
                    and max(c1_support, c2_support) >= config.support_threshold
                    and third_ratio <= config.foreign_fraction
                ):
                    if support_gap >= config.tie_margin:
                        chosen = c1 if c1_support > c2_support else c2
                    elif support_gap == 0.0 and config.tie_break != "pending":
                        chosen = (
                            min(c1, c2) if config.tie_break == "lower-id" else max(c1, c2)
                        )
                    # Otherwise: real ambiguity, leave pending.

            if chosen is not None:
                ids[i] = chosen
                status[i] = AUTO_NEIGHBOR
                progressed = True
            else:
                still_open.append(i)
        open_set = still_open
        if not open_set or not progressed:
            break

    # ---- Pending bookkeeping ----------------------------------------------
    pending_pixels: list[PendingPixel] = []
    for i in open_set:
        x = i % width
        y = i // width
        (d1, c1), (d2, c2) = ranking[i][0], ranking[i][1]
        rgb = (rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2])
        if d1 > config.distance_threshold:
            reason = "far_from_all_materials"
        elif (d2 - d1) < config.margin_threshold:
            reason = "between_two_materials_conflict"
        else:
            reason = "insufficient_neighborhood_evidence"
        reasons[i] = reason
        pending_pixels.append(PendingPixel(x, y, rgb, reason, c1, d1, c2, d2))

    counts_by_id: dict[int, int] = {m.id: 0 for m in materials}
    counts_by_status: dict[str, int] = {}
    for i in range(total):
        counts_by_status[status[i]] = counts_by_status.get(status[i], 0) + 1
        if ids[i] != PENDING_ID:
            counts_by_id[ids[i]] += 1

    return RepairResult(
        width=width,
        height=height,
        ids=ids,
        status=status,
        reasons=reasons,
        palette=palette,
        config=config,
        pending=pending_pixels,
        counts_by_id=counts_by_id,
        counts_by_status=counts_by_status,
    )


def apply_manual_assignments(
    result: RepairResult, assignments: dict[tuple[int, int], int]
) -> dict[str, int]:
    """Apply artist-chosen ids to pending coordinates.

    Returns a report dict with ``manual``, ``already_decided`` (coordinates
    that were not pending and were therefore skipped) and ``still_pending``
    counts. Raises :class:`PipelineError` on unknown ids or out-of-range
    coordinates.
    """
    known_ids = set(result.palette.by_id)
    already_decided = 0
    applied: list[int] = []
    for (x, y), mat_id in assignments.items():
        if not (0 <= x < result.width and 0 <= y < result.height):
            raise PipelineError(f"assignment coordinate ({x},{y}) is outside the image")
        if mat_id not in known_ids:
            raise PipelineError(f"assignment id {mat_id} is not in the color table")
        i = result.index(x, y)
        if result.status[i] == PENDING:
            applied.append(i)
        else:
            already_decided += 1
    for i in applied:
        mat_id = assignments[(i % result.width, i // result.width)]
        result.ids[i] = mat_id
        result.status[i] = MANUAL
        result.reasons[i] = None
        result.counts_by_id[mat_id] += 1
    result.counts_by_status[PENDING] = result.counts_by_status.get(PENDING, 0) - len(applied)
    result.counts_by_status[MANUAL] = result.counts_by_status.get(MANUAL, 0) + len(applied)
    result.pending = [
        p for p in result.pending if result.status[result.index(p.x, p.y)] == PENDING
    ]
    return {
        "manual": len(applied),
        "already_decided": already_decided,
        "still_pending": result.counts_by_status.get(PENDING, 0),
    }
