"""Connected regions and a small conjugate-gradient Poisson solver.

The compositor works on a local window: the part of the canvas touched by a
patch, expanded by one pixel so that the mask edge always has a known base
pixel to attach to.  All indices in this module are local to that window.

The discrete system is the standard 5-point Laplacian with

    A[p,p] = number of in-window neighbours of p,
    A[p,q] = -1 for each in-window neighbour q,

Unknowns are the mask-selected pixels; pixels with alpha 0 are Dirichlet
values and appear only on the right-hand side.  A selected pixel that touches
the window border simply has fewer neighbours, which is the no-flux (Neumann)
condition used when a patch is clipped by the canvas.
"""

from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass

NEIGHBOURS = ((1, 0), (-1, 0), (0, 1), (0, -1))
ANCHOR_WEIGHT = 1e-3


@dataclass
class Component:
    """A 4-connected region of the mask within the local window.

    ``interior`` indexes have mask alpha > 0 and are the Poisson unknowns.
    ``boundary`` indexes are in-window 4-neighbours with alpha 0; their base
    value is a Dirichlet condition.  An empty ``boundary`` means the region
    reaches every border of the window, so the system has no Dirichlet anchor.
    """

    interior: list[int]
    boundary: list[int]


def find_components(inside: list[bool], width: int, height: int) -> list[Component]:
    total = width * height
    seen = bytearray(total)
    components: list[Component] = []
    for start in range(total):
        if not inside[start] or seen[start]:
            continue
        queue = deque([start])
        seen[start] = 1
        interior: list[int] = []
        boundary: list[int] = []
        boundary_seen: set[int] = set()
        while queue:
            index = queue.popleft()
            interior.append(index)
            x = index % width
            y = index // width
            for dx, dy in NEIGHBOURS:
                nx, ny = x + dx, y + dy
                if nx < 0 or ny < 0 or nx >= width or ny >= height:
                    continue  # window edge: Neumann direction, not a boundary
                neighbour = ny * width + nx
                if inside[neighbour]:
                    if not seen[neighbour]:
                        seen[neighbour] = 1
                        queue.append(neighbour)
                elif neighbour not in boundary_seen:
                    boundary_seen.add(neighbour)
                    boundary.append(neighbour)
        components.append(Component(interior, boundary))
    return components


@dataclass
class SolveStats:
    iterations: int
    residual: float
    anchored: bool


def solve_component(width: int, height: int, component: Component, *,
                    right_hand_side: list[float], initial: list[float],
                    tolerance: float = 5e-3, max_iterations: int = 3000,
                    anchor: bool = False) -> tuple[list[float], SolveStats]:
    """Solve one channel of one component.

    ``right_hand_side`` and ``initial`` are indexed by local window pixel, but
    only the component's interior entries are read.  Returns the fused values
    for the interior pixels.

    When ``anchor`` is true (no Dirichlet boundary exists) a weak pull toward
    ``initial`` makes the singular Neumann system unique.  This preserves the
    base image's mean tone instead of letting a constant offset drift.
    """
    interior = component.interior
    count = len(interior)
    if count == 0:
        return [], SolveStats(0, 0.0, anchor)

    row_of: dict[int, int] = {index: row for row, index in enumerate(interior)}
    diagonal = [0.0] * count
    neighbour_rows: list[list[int]] = [[] for _ in range(count)]
    for row, index in enumerate(interior):
        x = index % width
        y = index // width
        degree = 0
        for dx, dy in NEIGHBOURS:
            nx, ny = x + dx, y + dy
            if nx < 0 or ny < 0 or nx >= width or ny >= height:
                continue
            degree += 1
            other = row_of.get(ny * width + nx)
            if other is not None:
                neighbour_rows[row].append(other)
        diagonal[row] = float(degree)
    if anchor:
        # Weak pull toward the base: makes the singular Neumann system
        # unique and preserves the base's mean tone.
        for row in range(count):
            diagonal[row] += ANCHOR_WEIGHT

    b = [right_hand_side[index] for index in interior]
    x = [float(initial[index]) for index in interior]
    if count == 1 and not neighbour_rows[0]:
        # A 1x1 window: no in-window neighbour at all.  There is no equation
        # to solve, and falling back to the initial (base) pixel is the only
        # stable answer.
        return x, SolveStats(0, 0.0, anchor)
    if any(value == 0.0 for value in diagonal):
        raise AssertionError("interior pixel has no neighbour but was not isolated")
    if anchor:
        for row in range(count):
            b[row] += ANCHOR_WEIGHT * x[row]

    def matvec(vector: list[float]) -> list[float]:
        result = [0.0] * count
        for row in range(count):
            total = diagonal[row] * vector[row]
            for other in neighbour_rows[row]:
                total -= vector[other]
            result[row] = total
        return result

    inverse_diagonal = [1.0 / value for value in diagonal]
    residual = matvec(x)
    for row in range(count):
        residual[row] = b[row] - residual[row]
    z = [residual[row] * inverse_diagonal[row] for row in range(count)]
    direction = z[:]
    rz = sum(residual[row] * z[row] for row in range(count))
    threshold = tolerance * tolerance * max(1.0, float(count))
    iterations = 0
    for iterations in range(1, max_iterations + 1):
        if rz <= threshold:
            break
        product = matvec(direction)
        denominator = sum(direction[row] * product[row] for row in range(count))
        if denominator <= 0.0:
            break
        step = rz / denominator
        for row in range(count):
            x[row] += step * direction[row]
            residual[row] -= step * product[row]
        z = [residual[row] * inverse_diagonal[row] for row in range(count)]
        rz_next = sum(residual[row] * z[row] for row in range(count))
        if rz_next <= threshold:
            rz = rz_next
            break
        ratio = rz_next / rz
        for row in range(count):
            direction[row] = z[row] + ratio * direction[row]
        rz = rz_next
    residual_norm = math.sqrt(sum(value * value for value in residual))
    return x, SolveStats(iterations, residual_norm, anchor)
