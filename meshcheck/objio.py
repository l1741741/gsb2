"""OBJ parsing and writing that preserves per-corner vertex/UV/normal pairing.

Faces are kept as triangles in their original file order.  Every corner stores
the position, texture-coordinate and normal indices that appeared on the
original ``f`` line, so flipping a face is only a reversal of its corner tuple.
Group, object and material state are recorded per face and re-emitted in the
same order.
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Iterable, Optional


class ObjFormatError(ValueError):
    """Raised when an OBJ file cannot be interpreted as a triangle mesh."""


@dataclass(frozen=True)
class Corner:
    """One face corner.  Index values are resolved, positive and 1-based."""

    v: int
    vt: Optional[int] = None
    vn: Optional[int] = None


@dataclass(frozen=True)
class Face:
    """A triangle plus the directive state inherited when it was read."""

    number: int                 # 1-based ordinal among ``f`` statements
    line: int                   # 1-based source line for diagnostics
    corners: tuple[Corner, Corner, Corner]
    group: str = ""
    material: Optional[str] = None
    object: Optional[str] = None

    def reversed(self) -> "Face":
        """Reverse winding while keeping every v/vt/vn triple paired."""
        return replace(self, corners=tuple(reversed(self.corners)))


@dataclass
class ObjModel:
    """Parsed OBJ data, retaining raw numeric tokens for lossless re-emission."""

    positions: list[list[str]] = field(default_factory=list)
    texcoords: list[list[str]] = field(default_factory=list)
    normals: list[list[str]] = field(default_factory=list)
    faces: list[Face] = field(default_factory=list)
    mtllibs: list[str] = field(default_factory=list)
    source_path: Optional[str] = None
    warnings: list[str] = field(default_factory=list)

    # -- geometry -----------------------------------------------------
    def position(self, index: int) -> tuple[float, float, float]:
        values = self.positions[index - 1]
        return float(values[0]), float(values[1]), float(values[2])

    def texcoord(self, index: int) -> tuple[float, float]:
        values = self.texcoords[index - 1]
        return float(values[0]), float(values[1])

    def normal(self, index: int) -> tuple[float, float, float]:
        values = self.normals[index - 1]
        return float(values[0]), float(values[1]), float(values[2])

    def triangle(self, face: Face) -> tuple[
        tuple[float, float, float],
        tuple[float, float, float],
        tuple[float, float, float],
    ]:
        return tuple(self.position(corner.v) for corner in face.corners)  # type: ignore[return-value]

    def bounds(self) -> Optional[tuple[tuple[float, float, float], tuple[float, float, float]]]:
        if not self.positions:
            return None
        lows = [float("inf")] * 3
        highs = [float("-inf")] * 3
        for raw in self.positions:
            for axis in range(3):
                value = float(raw[axis])
                lows[axis] = min(lows[axis], value)
                highs[axis] = max(highs[axis], value)
        return tuple(lows), tuple(highs)  # type: ignore[return-value]


def _resolve_index(token: str, count: int, kind: str, line_number: int) -> int:
    try:
        index = int(token)
    except ValueError:
        raise ObjFormatError(f"line {line_number}: invalid {kind} index {token!r}") from None
    if index == 0:
        raise ObjFormatError(f"line {line_number}: {kind} index 0 is not valid in OBJ")
    if index < 0:
        index = count + index + 1
    if index < 1 or index > count:
        raise ObjFormatError(
            f"line {line_number}: {kind} index {index} is out of range 1..{count}"
        )
    return index


def _parse_corner(token: str, model: ObjModel, line_number: int, face_token: str) -> Corner:
    fields = token.split("/")
    if len(fields) > 3:
        raise ObjFormatError(f"line {line_number}: malformed face corner {face_token!r}")
    if not fields[0]:
        raise ObjFormatError(f"line {line_number}: missing position index in {face_token!r}")
    v = _resolve_index(fields[0], len(model.positions), "position", line_number)
    vt = None
    vn = None
    if len(fields) >= 2 and fields[1]:
        vt = _resolve_index(fields[1], len(model.texcoords), "texture", line_number)
    if len(fields) >= 3 and fields[2]:
        vn = _resolve_index(fields[2], len(model.normals), "normal", line_number)
    if len(fields) >= 2 and fields[0] and fields[1] and not model.texcoords:
        raise ObjFormatError(f"line {line_number}: face references texture coordinates but none are defined")
    if len(fields) >= 3 and fields[2] and not model.normals:
        raise ObjFormatError(f"line {line_number}: face references normals but none are defined")
    return Corner(v=v, vt=vt, vn=vn)


def _logical_lines(text: str) -> Iterable[tuple[int, str]]:
    """Yield source lines, joining OBJ backslash continuations."""
    buffer = ""
    start = 0
    for line_number, raw in enumerate(text.splitlines(), start=1):
        line = raw.split("#", 1)[0].rstrip()
        if line.endswith("\\"):
            if not buffer:
                start = line_number
            buffer += line[:-1] + " "
            continue
        if buffer:
            line = buffer + line
            yield start, line
            buffer = ""
        else:
            yield line_number, line
    if buffer:
        yield start, buffer


def parse_obj_text(text: str, source_path: Optional[str] = None,
                   require_triangles: bool = True) -> ObjModel:
    model = ObjModel(source_path=source_path)
    current_group = ""
    current_material: Optional[str] = None
    current_object: Optional[str] = None
    face_number = 0

    for line_number, line in _logical_lines(text):
        stripped = line.strip()
        if not stripped:
            continue
        parts = stripped.split()
        keyword = parts[0]
        payload = parts[1:]

        if keyword == "v":
            if len(payload) < 3:
                raise ObjFormatError(f"line {line_number}: vertex needs at least 3 coordinates")
            for value in payload[:3]:
                try:
                    float(value)
                except ValueError:
                    raise ObjFormatError(f"line {line_number}: invalid vertex coordinate {value!r}") from None
            model.positions.append(payload)
        elif keyword == "vt":
            if len(payload) < 2:
                raise ObjFormatError(f"line {line_number}: texture coordinate needs u and v")
            model.texcoords.append(payload)
        elif keyword == "vn":
            if len(payload) < 3:
                raise ObjFormatError(f"line {line_number}: normal needs 3 components")
            model.normals.append(payload)
        elif keyword == "f":
            face_number += 1
            if require_triangles and len(payload) != 3:
                raise ObjFormatError(
                    f"line {line_number}: face has {len(payload)} corners; this tool expects triangles"
                )
            if len(payload) < 3:
                raise ObjFormatError(f"line {line_number}: face has fewer than 3 corners")
            if len(payload) > 3:
                raise ObjFormatError(
                    f"line {line_number}: non-triangle faces are not supported; triangulate the mesh first"
                )
            corners = tuple(
                _parse_corner(token, model, line_number, token) for token in payload
            )
            model.faces.append(Face(
                number=face_number,
                line=line_number,
                corners=corners,  # type: ignore[arg-type]
                group=current_group,
                material=current_material,
                object=current_object,
            ))
        elif keyword == "g":
            current_group = " ".join(payload)
        elif keyword == "o":
            current_object = " ".join(payload) if payload else None
        elif keyword == "usemtl":
            current_material = " ".join(payload) if payload else None
        elif keyword == "mtllib":
            if payload:
                model.mtllibs.append(" ".join(payload))
        elif keyword in {"s", "vp", "p", "l", "curv", "surf", "parm", "end", "trim",
                         "hole", "scrv", "sp", "con", "deg", "bmat", "step", "cstype",
                         "bevel", "c_interp", "d_interp", "lod", "shadow_obj",
                         "trace_obj", "ctech", "stech", "mg", "maplib", "usemap"}:
            # Directives with no bearing on triangle topology are ignored but
            # deliberately not misparsed as geometry.
            continue
        else:
            model.warnings.append(f"line {line_number}: ignored unsupported directive {keyword!r}")

    if not model.positions:
        raise ObjFormatError("OBJ contains no positions")
    if not model.faces:
        raise ObjFormatError("OBJ contains no faces")
    return model


def parse_obj(path: str | Path, require_triangles: bool = True) -> ObjModel:
    path = Path(path)
    try:
        text = path.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        text = path.read_text(encoding="latin-1")
    return parse_obj_text(text, source_path=str(path), require_triangles=require_triangles)


def _format_corner(corner: Corner) -> str:
    if corner.vt is not None and corner.vn is not None:
        return f"{corner.v}/{corner.vt}/{corner.vn}"
    if corner.vt is not None:
        return f"{corner.v}/{corner.vt}"
    if corner.vn is not None:
        return f"{corner.v}//{corner.vn}"
    return str(corner.v)


def format_float(value: float) -> str:
    text = f"{value:.7g}"
    if text == "-0":
        text = "0"
    return text


def serialize_obj(model: ObjModel, header: Optional[Iterable[str]] = None) -> str:
    """Write an OBJ while preserving face order, groups and materials."""
    lines: list[str] = []
    if header:
        lines.extend(f"# {text}" for text in header)
    for mtllib in model.mtllibs:
        lines.append(f"mtllib {mtllib}")
    for raw in model.positions:
        lines.append("v " + " ".join(raw))
    for raw in model.texcoords:
        lines.append("vt " + " ".join(raw))
    for raw in model.normals:
        lines.append("vn " + " ".join(raw))

    current_object: Optional[str] = None
    current_group: Optional[str] = None
    current_material: Optional[str] = None
    seen_face = False
    for face in model.faces:
        if face.object != current_object:
            if face.object is None:
                if seen_face:
                    lines.append("o")
            else:
                lines.append(f"o {face.object}")
            current_object = face.object
        if face.group != current_group or (not seen_face and face.group):
            lines.append(f"g {face.group}".rstrip())
            current_group = face.group
        if face.material != current_material:
            if face.material is not None:
                lines.append(f"usemtl {face.material}")
            elif seen_face:
                lines.append("usemtl")
            current_material = face.material
        lines.append("f " + " ".join(_format_corner(corner) for corner in face.corners))
        seen_face = True
    return "\n".join(lines) + "\n"


def write_obj(model: ObjModel, path: str | Path, header: Optional[Iterable[str]] = None) -> None:
    Path(path).write_text(serialize_obj(model, header=header), encoding="utf-8")


def with_flipped_faces(model: ObjModel, flipped: Iterable[int]) -> ObjModel:
    """Return a model whose selected faces have reversed winding."""
    flipped_set = set(flipped)
    faces = [
        face.reversed() if face.number in flipped_set else face
        for face in model.faces
    ]
    return replace(model, faces=faces, source_path=model.source_path)


def append_face_normals(model: ObjModel, faces: Iterable[int]) -> ObjModel:
    """Append one flat geometric normal per selected face and bind it to all corners.

    Existing normals are left untouched.  Selected faces get a fresh ``vn``
    entry that is consistent with their *current* winding.
    """
    selected = set(faces)
    if not selected:
        return model
    normals = [list(raw) for raw in model.normals]
    updated_faces: list[Face] = []
    for face in model.faces:
        if face.number not in selected:
            updated_faces.append(face)
            continue
        a, b, c = model.triangle(face)
        ux, uy, uz = b[0] - a[0], b[1] - a[1], b[2] - a[2]
        wx, wy, wz = c[0] - a[0], c[1] - a[1], c[2] - a[2]
        nx = uy * wz - uz * wy
        ny = uz * wx - ux * wz
        nz = ux * wy - uy * wx
        length = (nx * nx + ny * ny + nz * nz) ** 0.5
        if length <= 1e-15:
            # A degenerate face has no meaningful normal; keep its original binding.
            updated_faces.append(face)
            continue
        normal = [format_float(nx / length), format_float(ny / length), format_float(nz / length)]
        normals.append(normal)
        normal_index = len(normals)
        updated_faces.append(replace(
            face,
            corners=tuple(
                Corner(v=corner.v, vt=corner.vt, vn=normal_index) for corner in face.corners
            ),  # type: ignore[arg-type]
        ))
    return replace(model, faces=updated_faces, normals=normals, source_path=model.source_path)
