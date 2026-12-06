"""Topology analysis for position-welded triangle meshes.

Adjacency is defined by shared *position* indices, never by texture-coordinate
indices.  Two triangles on opposite sides of a UV seam therefore remain
adjacent, while duplicated positions are treated as distinct vertices.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Iterator, Optional

from .objio import Face, ObjModel

Vec3 = tuple[float, float, float]


@dataclass(frozen=True)
class EdgeKey:
    a: int
    b: int

    @classmethod
    def make(cls, first: int, second: int) -> "EdgeKey":
        return cls(min(first, second), max(first, second))

    def __str__(self) -> str:
        return f"{self.a}-{self.b}"


@dataclass(frozen=True)
class EdgeUse:
    face: int
    # True when the face traverses a -> b, False when it traverses b -> a.
    forward: bool


@dataclass
class EdgeRecord:
    key: EdgeKey
    uses: list[EdgeUse] = field(default_factory=list)

    @property
    def is_boundary(self) -> bool:
        return len(self.uses) == 1

    @property
    def is_non_manifold(self) -> bool:
        return len(self.uses) > 2

    @property
    def is_manifold(self) -> bool:
        return len(self.uses) == 2


@dataclass(frozen=True)
class Issue:
    kind: str
    faces: tuple[int, ...]
    component: int
    detail: str
    data: dict = field(default_factory=dict)


@dataclass
class Island:
    """A face group that can be orientation-propagated independently.

    Islands are connected components after removing edges shared by more than
    two faces, so a non-manifold junction never merges two shells into one
    orientation decision.
    """

    number: int
    faces: tuple[int, ...]
    component: int
    closed: bool = False
    touches_non_manifold: bool = False
    boundary_edges: int = 0

    @property
    def anchor(self) -> int:
        return self.faces[0]


@dataclass
class Component:
    number: int
    faces: tuple[int, ...]
    islands: tuple[int, ...] = ()


def _dot(a: Vec3, b: Vec3) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _cross(a: Vec3, b: Vec3) -> Vec3:
    return (
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    )


def triangle_area2(a: Vec3, b: Vec3, c: Vec3) -> float:
    """Twice the triangle area (length of the cross product)."""
    u = (b[0] - a[0], b[1] - a[1], b[2] - a[2])
    w = (c[0] - a[0], c[1] - a[1], c[2] - a[2])
    n = _cross(u, w)
    return (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]) ** 0.5


def triangle_volume_sign(a: Vec3, b: Vec3, c: Vec3) -> float:
    """Signed tetra volume of one triangle with the origin (dot(a, bxc)/6)."""
    return _dot(a, _cross(b, c)) / 6.0


def face_edges(face: Face) -> Iterator[tuple[EdgeKey, bool]]:
    corners = face.corners
    for index in range(3):
        first = corners[index].v
        second = corners[(index + 1) % 3].v
        if first == second:
            # Self-loops carry no orientation information.
            continue
        yield EdgeKey.make(first, second), first < second


class MeshTopology:
    """Edges, degenerate faces, components, islands and winding conflicts."""

    def __init__(self, model: ObjModel, degenerate_epsilon: float = 1e-10):
        self.model = model
        self.degenerate_epsilon = degenerate_epsilon
        self.edges: dict[EdgeKey, EdgeRecord] = {}
        self.face_to_component: dict[int, int] = {}
        self.face_to_island: dict[int, int] = {}
        self.degenerate: dict[int, str] = {}
        self.components: list[Component] = []
        self.islands: list[Island] = []
        self._face_neighbors: dict[int, list[tuple[int, EdgeKey]]] = {}
        self._build()

    # ------------------------------------------------------------------
    # Construction
    # ------------------------------------------------------------------
    def _is_degenerate(self, face: Face) -> Optional[str]:
        positions = [corner.v for corner in face.corners]
        if len(set(positions)) < 3:
            return "两个或更多角使用同一位置索引"
        a, b, c = self.model.triangle(face)

        def distance(p: Vec3, q: Vec3) -> float:
            return (
                (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2
            ) ** 0.5

        longest = max(distance(a, b), distance(b, c), distance(c, a))
        if longest <= 0.0:
            return "零长度三角形"
        area2 = triangle_area2(a, b, c)
        # Relative test: a triangle whose height is negligible against its
        # longest edge is treated as collinear / zero-area.
        if area2 <= (longest * longest) * self.degenerate_epsilon:
            return f"共线或近零面积(2A={area2:.3g}, 最长边={longest:.3g})"
        return None

    def _build(self) -> None:
        for face in self.model.faces:
            reason = self._is_degenerate(face)
            if reason:
                self.degenerate[face.number] = reason
            for key, forward in face_edges(face):
                record = self.edges.setdefault(key, EdgeRecord(key))
                record.uses.append(EdgeUse(face.number, forward))

        degenerate_numbers = set(self.degenerate)

        # Manifold-only adjacency, used for orientation propagation.
        for record in self.edges.values():
            if not record.is_manifold:
                continue
            first, second = record.uses
            if first.face in degenerate_numbers or second.face in degenerate_numbers:
                continue
            self._face_neighbors.setdefault(first.face, []).append((second.face, record.key))
            self._face_neighbors.setdefault(second.face, []).append((first.face, record.key))

        # Components: connected through any shared position edge.
        all_faces = [face.number for face in self.model.faces]
        component_parent = {face: face for face in all_faces}

        def find(x: int) -> int:
            while component_parent[x] != x:
                component_parent[x] = component_parent[component_parent[x]]
                x = component_parent[x]
            return x

        def union(x: int, y: int) -> None:
            rx, ry = find(x), find(y)
            if rx != ry:
                component_parent[ry] = rx

        for record in self.edges.values():
            faces = [use.face for use in record.uses]
            for other in faces[1:]:
                union(faces[0], other)

        groups: dict[int, list[int]] = {}
        for face in all_faces:
            groups.setdefault(find(face), []).append(face)
        ordered = sorted(groups.values(), key=lambda faces: min(faces))
        for number, faces in enumerate(ordered, start=1):
            self.components.append(Component(number=number, faces=tuple(sorted(faces))))
            for face in faces:
                self.face_to_component[face] = number

        # Islands: connected through manifold edges only.
        island_parent = {face: face for face in all_faces}

        def island_find(x: int) -> int:
            while island_parent[x] != x:
                island_parent[x] = island_parent[island_parent[x]]
                x = island_parent[x]
            return x

        for first, neighbors in self._face_neighbors.items():
            for second, _ in neighbors:
                a, b = island_find(first), island_find(second)
                if a != b:
                    island_parent[b] = a

        island_groups: dict[int, list[int]] = {}
        for face in all_faces:
            if face in degenerate_numbers:
                # A degenerate face never anchors an orientation decision; it
                # still reports through the component it belongs to.
                continue
            island_groups.setdefault(island_find(face), []).append(face)

        ordered_islands = sorted(island_groups.values(), key=lambda faces: min(faces))
        island_owner = {
            face: number for number, faces in enumerate(ordered_islands, start=1)
            for face in faces
        }
        boundary_counts = [0] * (len(ordered_islands) + 1)
        non_manifold_islands: set[int] = set()
        for record in self.edges.values():
            owners = {island_owner[use.face] for use in record.uses
                      if use.face in island_owner}
            if record.is_boundary:
                if len(owners) == 1:
                    boundary_counts[next(iter(owners))] += 1
            elif record.is_non_manifold:
                non_manifold_islands.update(owners)

        for number, faces in enumerate(ordered_islands, start=1):
            boundary = boundary_counts[number]
            non_manifold = number in non_manifold_islands
            closed = boundary == 0 and not non_manifold
            island = Island(
                number=number,
                faces=tuple(sorted(faces)),
                component=self.face_to_component[faces[0]],
                closed=closed,
                touches_non_manifold=non_manifold,
                boundary_edges=boundary,
            )
            self.islands.append(island)
            for face in faces:
                self.face_to_island[face] = number

        for component in self.components:
            island_numbers = sorted({
                self.face_to_island[face] for face in component.faces
                if face in self.face_to_island
            })
            component.islands = tuple(island_numbers)

    # ------------------------------------------------------------------
    # Queries
    # ------------------------------------------------------------------
    @property
    def boundary_edges(self) -> list[EdgeRecord]:
        return [record for record in self.edges.values() if record.is_boundary]

    @property
    def non_manifold_edges(self) -> list[EdgeRecord]:
        return [record for record in self.edges.values() if record.is_non_manifold]

    def manifold_neighbors(self, face: int) -> list[tuple[int, EdgeKey]]:
        return self._face_neighbors.get(face, [])

    def edge_conflicts(self) -> list[EdgeRecord]:
        """Two-face edges whose faces traverse the edge in the same direction."""
        return [
            record for record in self.edges.values()
            if record.is_manifold and record.uses[0].forward == record.uses[1].forward
        ]

    def island_of(self, face: int) -> Optional[Island]:
        number = self.face_to_island.get(face)
        if number is None:
            return None
        return self.islands[number - 1]

    def component_of(self, face: int) -> Optional[Component]:
        number = self.face_to_component.get(face)
        if number is None:
            return None
        return self.components[number - 1]

    def signed_volume(self, faces: set[int]) -> float:
        total = 0.0
        for face in self.model.faces:
            if face.number not in faces:
                continue
            a, b, c = self.model.triangle(face)
            total += triangle_volume_sign(a, b, c)
        return total

    def bounds_scale(self) -> float:
        bounds = self.model.bounds()
        if not bounds:
            return 1.0
        lows, highs = bounds
        diagonal = sum((highs[axis] - lows[axis]) ** 2 for axis in range(3)) ** 0.5
        return diagonal if diagonal > 0 else 1.0

    def summary(self) -> dict:
        return {
            "vertices": len(self.model.positions),
            "texcoords": len(self.model.texcoords),
            "normals": len(self.model.normals),
            "faces": len(self.model.faces),
            "edges": len(self.edges),
            "components": len(self.components),
            "islands": len(self.islands),
            "degenerate_faces": len(self.degenerate),
            "boundary_edges": len(self.boundary_edges),
            "non_manifold_edges": len(self.non_manifold_edges),
            "winding_conflicts": len(self.edge_conflicts()),
        }

    # ------------------------------------------------------------------
    # Issues
    # ------------------------------------------------------------------
    def issues(self) -> list[Issue]:
        issues: list[Issue] = []
        for record in sorted(self.edges.values(), key=lambda item: (item.key.a, item.key.b)):
            faces = sorted(use.face for use in record.uses)
            component = self.face_to_component.get(faces[0], 0) if faces else 0
            if record.is_boundary:
                issues.append(Issue(
                    kind="boundary_edge",
                    faces=tuple(faces),
                    component=component,
                    detail=f"边 {record.key} 只被 1 个面使用",
                    data={"edge": str(record.key)},
                ))
            elif record.is_non_manifold:
                issues.append(Issue(
                    kind="non_manifold_edge",
                    faces=tuple(faces),
                    component=component,
                    detail=f"边 {record.key} 被 {len(record.uses)} 个面共用",
                    data={"edge": str(record.key), "uses": len(record.uses)},
                ))
            else:
                first, second = record.uses
                if first.forward == second.forward:
                    issues.append(Issue(
                        kind="winding_conflict",
                        faces=(first.face, second.face),
                        component=component,
                        detail=(
                            f"相邻面沿边 {record.key} 同向绕行"
                            f"(两面对该边方向均为 {'a->b' if first.forward else 'b->a'})"
                        ),
                        data={"edge": str(record.key), "direction": "a->b" if first.forward else "b->a"},
                    ))

        for face_number in sorted(self.degenerate):
            face = self.model.faces[face_number - 1]
            issues.append(Issue(
                kind="degenerate_face",
                faces=(face_number,),
                component=self.face_to_component.get(face_number, 0),
                detail=f"面 {face_number} 退化: {self.degenerate[face_number]}",
                data={"line": face.line},
            ))
        return issues

    def issues_by_component(self) -> dict[int, list[Issue]]:
        grouped: dict[int, list[Issue]] = {}
        for issue in self.issues():
            grouped.setdefault(issue.component, []).append(issue)
        return grouped
