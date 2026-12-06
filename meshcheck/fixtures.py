"""Deterministic fixture meshes for self-checking the tool.

The three required inputs:

* ``closed_box`` — a closed cube with three deliberately reversed faces.
  A correct repair orients every face outward (positive signed volume) and
  each corner keeps its vertex/texture-coordinate pairing.
* ``uv_seam_open_patch`` — an open strip whose two halves meet along a UV
  seam: they share position indices but use different texture-coordinate
  indices.  The halves must still be treated as adjacent, the left half's
  reference face must keep its winding, the right half is repaired, and a
  detached triangle component must stay byte-for-byte unchanged.
* ``three_faces_edge`` — a sheet plus two flaps meeting on one edge used by
  three faces (non-manifold).  The two-face sheet has an internal winding
  conflict that *is* repaired, while both flaps stay exactly as delivered:
  the repair never crosses the non-manifold junction.

The fixtures deliberately give every corner its own VT index so that a
naive "reverse the whole corner list" repair still has to preserve the
pairing to pass verification.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from .objio import ObjModel, parse_obj_text

BOX_VERTS = [
    (-1.0, -1.0, -1.0),  # 1
    (1.0, -1.0, -1.0),   # 2
    (1.0, 1.0, -1.0),    # 3
    (-1.0, 1.0, -1.0),   # 4
    (-1.0, -1.0, 1.0),   # 5
    (1.0, -1.0, 1.0),    # 6
    (1.0, 1.0, 1.0),     # 7
    (-1.0, 1.0, 1.0),    # 8
]

# Outward-facing triangles for the cube, counter-clockwise seen from outside.
BOX_OUTWARD = [
    (1, 3, 2), (1, 4, 3),       # -Z
    (5, 6, 7), (5, 7, 8),       # +Z
    (1, 2, 6), (1, 6, 5),       # -Y
    (3, 4, 8), (3, 8, 7),       # +Y
    (1, 5, 8), (1, 8, 4),       # -X
    (2, 3, 7), (2, 7, 6),       # +X
]

BOX_REVERSED = {2, 6, 11}


def closed_box_obj() -> str:
    lines = ["# closed_box: 8 vertices, 12 triangles, faces 2/6/11 reversed"]
    for x, y, z in BOX_VERTS:
        lines.append(f"v {x:.6g} {y:.6g} {z:.6g}")
    for face_number in range(1, len(BOX_OUTWARD) + 1):
        for slot in range(3):
            u = (face_number - 1) * 0.08 + slot * 0.02
            v = 0.25 + slot * 0.1
            lines.append(f"vt {u:.6g} {v:.6g}")
    lines.append("g box")
    lines.append("usemtl box_material")
    for face_number, triple in enumerate(BOX_OUTWARD, start=1):
        corners = []
        for slot, position in enumerate(triple):
            vt = (face_number - 1) * 3 + slot + 1
            corners.append(f"{position}/{vt}")
        if face_number in BOX_REVERSED:
            corners.reverse()
        lines.append("f " + " ".join(corners))
    return "\n".join(lines) + "\n"


def uv_seam_open_patch_obj() -> str:
    verts = [
        (0.0, -0.5, 0.0),  # 1
        (1.0, -0.5, 0.0),  # 2
        (1.0, 0.5, 0.0),   # 3
        (0.0, 0.5, 0.0),   # 4
        (2.0, -0.5, 0.0),  # 5
        (2.0, 0.5, 0.0),   # 6
        (4.0, -0.5, -1.0), # 7  detached triangle, offset in depth
        (5.0, -0.5, -1.0), # 8
        (4.0, 0.5, -1.0),  # 9
    ]
    lines = ["# uv_seam_open_patch: open strip split by a UV seam"]
    for x, y, z in verts:
        lines.append(f"v {x:.6g} {y:.6g} {z:.6g}")
    # Left half uses vt 1..4, right half uses vt 5..8; the seam positions 2
    # and 3 therefore carry different VT indices on each side.
    for u, v in [
        (0.0, 0.0), (0.4, 0.0), (0.4, 1.0), (0.0, 1.0),
        (0.6, 0.0), (1.0, 0.0), (1.0, 1.0), (0.6, 1.0),
        (0.25, 0.25), (0.75, 0.25), (0.25, 0.75),
    ]:
        lines.append(f"vt {u:.6g} {v:.6g}")

    lines.append("g seam_strip")
    lines.append("usemtl strip_material")
    # Left half (faces 1-2): consistent, face 1 is the declared reference.
    lines.append("f 1/1 2/2 3/3")
    lines.append("f 1/1 3/3 4/4")
    # Right half (faces 3-4): both are authored coherently with each other but
    # reversed relative to the left half; the seam edge 2-3 is the UV seam and
    # is therefore a real adjacency plus a real winding conflict.
    lines.append("f 5/7 6/6 3/5")
    lines.append("f 5/7 2/8 3/5")
    lines.append("")
    lines.append("g detached")
    lines.append("usemtl intact_material")
    lines.append("f 7/9 8/10 9/11")
    return "\n".join(lines) + "\n"


def three_faces_edge_obj() -> str:
    verts = [
        (0.0, 0.0, 0.0),   # 1  shared spine
        (1.0, 0.0, 0.0),   # 2  shared spine
        (0.0, 1.0, 0.0),   # 3  sheet A
        (1.0, 1.0, 0.0),   # 4  sheet A
        (0.0, -1.0, 0.0),  # 5  flap 1
        (0.0, 0.0, 1.0),   # 6  flap 2
    ]
    lines = ["# three_faces_edge: edge 1-2 is used by faces 1, 3 and 4"]
    for x, y, z in verts:
        lines.append(f"v {x:.6g} {y:.6g} {z:.6g}")
    for index in range(1, 13):
        lines.append(f"vt {(index - 1) / 12.0:.6g} {index / 12.0:.6g}")
    lines.append("g junction")
    lines.append("usemtl junction_material")
    # Sheet faces share edge 1-4.  Face 1 is the reference; face 2 is written
    # the same way round, so it conflicts and gets flipped by the repair.
    lines.append("f 1/1 2/2 4/3")     # face 1 (reference)
    lines.append("f 1/4 3/5 4/6")     # face 2, repaired
    # Flap 1 and flap 2 also use the spine edge 1-2, making it non-manifold.
    # The repair never propagates across that edge; both flaps keep original
    # winding and are reported as scope-limited.
    lines.append("f 2/7 1/8 5/9")     # face 3
    lines.append("f 1/10 2/11 6/12")  # face 4
    return "\n".join(lines) + "\n"


@dataclass(frozen=True)
class Fixture:
    name: str
    text: str
    reference_faces: tuple[int, ...]
    expectation: str


FIXTURES: dict[str, Fixture] = {
    "closed_box": Fixture(
        name="closed_box",
        text=closed_box_obj(),
        reference_faces=(),
        expectation="封闭盒修复后所有面朝外(有符号体积 > 0)，且角上的 v/vt 配对不变",
    ),
    "uv_seam_open_patch": Fixture(
        name="uv_seam_open_patch",
        text=uv_seam_open_patch_obj(),
        reference_faces=(1,),
        expectation="接缝两侧仍判相邻；面 1 保持原朝向；面 4 被翻转；独立三角面原样保留",
    ),
    "three_faces_edge": Fixture(
        name="three_faces_edge",
        text=three_faces_edge_obj(),
        reference_faces=(),
        expectation="边 1-2 被 3 个面共用；两面板内的面 2 被翻转；跨非流形边的翻片 3、4 保持原值",
    ),
}


def write_fixtures(directory: str | Path) -> dict[str, Path]:
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    written: dict[str, Path] = {}
    for name, fixture in FIXTURES.items():
        path = directory / f"{name}.obj"
        path.write_text(fixture.text, encoding="utf-8")
        written[name] = path
    return written


def load_fixture(name: str) -> tuple[Fixture, ObjModel]:
    fixture = FIXTURES[name]
    return fixture, parse_obj_text(fixture.text, source_path=f"{name}.obj")
