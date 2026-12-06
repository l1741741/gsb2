"""Consistent-winding repair with explicit, conservative scope.

Rules
-----
* Orientation is propagated inside *islands*: face groups joined only by
  two-face (manifold) edges.  Edges shared by three or more faces split the
  repair scope, so a non-manifold junction never forces one shell's winding
  onto another.
* A closed island is oriented outward when its signed volume clearly says
  which side is outside; otherwise its reference face keeps its original
  winding and the ambiguity is reported.
* An open island keeps an explicitly chosen reference face unchanged.  If no
  reference is supplied the island's lowest-numbered face is used.
* Degenerate faces and islands that cannot be oriented consistently at all
  are left untouched and listed.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Iterable, Optional

from .objio import ObjModel, with_flipped_faces
from .topology import EdgeKey, Island, MeshTopology, triangle_volume_sign


MODE_LABELS = {
    "closed_outward": "封闭片，朝外定向",
    "closed_ambiguous": "封闭片，内外无法判定，保留参考面朝向",
    "open_reference": "开放片，保留参考面朝向",
    "unresolved_non_orientable": "无法全片一致定向，未改动",
}


@dataclass
class IslandPlan:
    island: int
    component: int
    faces: tuple[int, ...]
    mode: str
    reference_face: Optional[int] = None
    flips: tuple[int, ...] = ()
    signed_volume: Optional[float] = None
    outward: Optional[bool] = None
    note: str = ""

    @property
    def label(self) -> str:
        return MODE_LABELS.get(self.mode, self.mode)


@dataclass
class RepairPlan:
    topology: MeshTopology
    islands: list[IslandPlan] = field(default_factory=list)
    flipped_faces: tuple[int, ...] = ()
    # Every face whose winding is left as delivered (flipped is the complement).
    untouched_faces: tuple[int, ...] = ()
    # Faces in islands that could not be oriented consistently, plus degenerate
    # faces: these are the faces explicitly excluded from repair scope.
    unresolved_faces: tuple[int, ...] = ()
    # Islands separated from their neighbours only by non-manifold edges; they
    # were oriented internally but their junction was never used as a constraint.
    scope_limited_islands: tuple[int, ...] = ()
    notes: list[str] = field(default_factory=list)

    def island_for(self, number: int) -> Optional[IslandPlan]:
        for plan in self.islands:
            if plan.island == number:
                return plan
        return None


def _orient_island(
    topology: MeshTopology,
    island: Island,
    reference_face: Optional[int],
) -> tuple[Optional[dict[int, bool], EdgeKey]]:
    """BFS over manifold edges inside one island.

    Returns ``(flips, conflict_edge)`` where ``flips`` maps face number to
    whether its winding must be reversed relative to the anchor.  ``None``
    means the island is non-orientable and must be left alone.
    """
    anchor = island.faces[0]
    if reference_face is not None and reference_face in island.faces:
        anchor = reference_face
    flips: dict[int, bool] = {anchor: False}
    stack = [anchor]
    island_faces = set(island.faces)

    while stack:
        current = stack.pop()
        for neighbor, edge in topology.manifold_neighbors(current):
            if neighbor not in island_faces:
                continue
            record = topology.edges[edge]
            current_use = next(use for use in record.uses if use.face == current)
            neighbor_use = next(use for use in record.uses if use.face == neighbor)
            # Neighbours agree only when they traverse the shared edge in
            # opposite directions.
            inconsistent = current_use.forward == neighbor_use.forward
            wanted = flips[current] ^ inconsistent
            if neighbor in flips:
                if flips[neighbor] != wanted:
                    return None, edge
            else:
                flips[neighbor] = wanted
                stack.append(neighbor)
    return flips, None


def _oriented_volume(topology: MeshTopology, island: Island,
                     flipped: set[int]) -> float:
    total = 0.0
    for face in topology.model.faces:
        if face.number not in island.faces:
            continue
        a, b, c = topology.model.triangle(face)
        sign = -1.0 if face.number in flipped else 1.0
        total += sign * triangle_volume_sign(a, b, c)
    return total


def build_repair_plan(
    topology: MeshTopology,
    reference_faces: Iterable[int] = (),
    volume_epsilon: float = 1e-6,
) -> RepairPlan:
    model = topology.model
    reference_set = set(reference_faces)
    plan = RepairPlan(topology=topology)
    flipped: set[int] = set()
    valid_faces = {face.number for face in model.faces}

    for face in sorted(reference_set):
        if face not in valid_faces:
            plan.notes.append(f"参考面 {face} 不存在，已忽略")
        elif topology.island_of(face) is None:
            plan.notes.append(f"参考面 {face} 是退化面，忽略其朝向参考")
    reference_set &= valid_faces

    scale = topology.bounds_scale()
    volume_threshold = (scale ** 3) * volume_epsilon

    for island in topology.islands:
        island_reference = next(
            (face for face in island.faces if face in reference_set), None
        )
        flips, conflict = _orient_island(topology, island, island_reference)

        if flips is None:
            plan.islands.append(IslandPlan(
                island=island.number,
                component=island.component,
                faces=island.faces,
                mode="unresolved_non_orientable",
                reference_face=island_reference,
                note=(
                    f"在边 {conflict} 处相邻面约束互相矛盾，无法全片一致定向；"
                    f"该片 {len(island.faces)} 个面全部保持原值"
                ),
            ))
            continue

        candidate_flips = {face for face, flip in flips.items() if flip}
        signed_volume: Optional[float] = None
        outward: Optional[bool] = None
        note = ""

        if island.closed:
            volume = _oriented_volume(topology, island, candidate_flips)
            signed_volume = volume
            if abs(volume) > volume_threshold:
                outward = volume > 0
                if not outward:
                    # Invert the whole island: every face toggles.
                    candidate_flips = set(island.faces) - candidate_flips
                    note = "整片按体积判定为内向，已全部翻转以朝外"
                else:
                    note = "整片按体积判定为朝外，仅翻转制造冲突的面"
                if island_reference is not None:
                    note += f"；参考面 {island_reference} 的朝向被朝外规则覆盖"
            else:
                fallback = island_reference if island_reference is not None else island.faces[0]
                note = (
                    f"封闭片的体积信号过弱(|V|={abs(volume):.3g} ≤ {volume_threshold:.3g})，"
                    f"无法可靠判定内外面；保留参考面 {fallback} 的原始朝向"
                )
            mode = "closed_outward" if outward is not None else "closed_ambiguous"
            reference = None if outward is not None else (
                island_reference if island_reference is not None else island.faces[0]
            )
        else:
            mode = "open_reference"
            reference = island_reference if island_reference is not None else island.faces[0]
            if island.touches_non_manifold:
                note = "该片经非流形边与其他壳相连，跨非流形边不传播朝向；内部以参考面定向"
            elif reference != island_reference:
                note = f"未指定参考面，使用片内最小编号面 {reference} 保持原朝向"

        flipped.update(candidate_flips)
        plan.islands.append(IslandPlan(
            island=island.number,
            component=island.component,
            faces=island.faces,
            mode=mode,
            reference_face=reference,
            flips=tuple(sorted(candidate_flips)),
            signed_volume=signed_volume,
            outward=outward,
            note=note,
        ))

    degenerate = set(topology.degenerate)
    unresolved = {
        face for island_plan in plan.islands
        if island_plan.mode == "unresolved_non_orientable"
        for face in island_plan.faces
    } | degenerate
    scope_limited = {
        island_plan.island for island_plan in plan.islands
        if topology.islands[island_plan.island - 1].touches_non_manifold
    }
    plan.flipped_faces = tuple(sorted(flipped))
    plan.untouched_faces = tuple(sorted(valid_faces - flipped))
    plan.unresolved_faces = tuple(sorted(unresolved))
    plan.scope_limited_islands = tuple(sorted(scope_limited))

    kept = len(plan.untouched_faces)
    if plan.flipped_faces:
        plan.notes.append(
            f"共翻转 {len(plan.flipped_faces)} 个面，其余 {kept} 个面保持原始绕序"
        )
    else:
        plan.notes.append(f"没有需要翻转的面，{kept} 个面全部保持原始绕序")
    if degenerate:
        plan.notes.append(
            f"退化面 {len(degenerate)} 个未参与修复: "
            + ", ".join(map(str, sorted(degenerate)))
        )
    unresolved_islands = {
        island_plan.island for island_plan in plan.islands
        if island_plan.mode == "unresolved_non_orientable"
    }
    if unresolved_islands:
        faces = sorted(
            face for island_plan in plan.islands
            if island_plan.mode == "unresolved_non_orientable"
            for face in island_plan.faces
        )
        plan.notes.append(
            f"无法一致定向的面 {len(faces)} 个，已原样保留: " + ", ".join(map(str, faces))
        )
    if scope_limited:
        limited_faces = sorted(
            face for island_plan in plan.islands
            if island_plan.island in scope_limited
            for face in island_plan.faces
        )
        plan.notes.append(
            f"因非流形边被切分出的定向片 {len(scope_limited)} 个"
            f"（面 {', '.join(map(str, limited_faces))}）未跨非流形边传播朝向；"
            "各片内部仍按自己的参考面定向"
        )
    return plan


def apply_repair(model: ObjModel, plan: RepairPlan) -> ObjModel:
    return with_flipped_faces(model, plan.flipped_faces)


def plan_to_dict(plan: RepairPlan) -> dict:
    return {
        "flipped_faces": list(plan.flipped_faces),
        "untouched_faces": list(plan.untouched_faces),
        "unresolved_faces": list(plan.unresolved_faces),
        "scope_limited_islands": list(plan.scope_limited_islands),
        "notes": list(plan.notes),
        "islands": [
            {
                "island": island.island,
                "component": island.component,
                "faces": list(island.faces),
                "mode": island.mode,
                "reference_face": island.reference_face,
                "flipped_faces": list(island.flips),
                "signed_volume": island.signed_volume,
                "outward": island.outward,
                "note": island.note,
            }
            for island in plan.islands
        ],
    }
