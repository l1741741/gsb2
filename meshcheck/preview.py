"""Software rasteriser for before/after back-face-culling previews.

The camera is a small orbit camera: azimuth/elevation around the mesh bounds
centre with orthographic projection.  A preview pair always shares one
``Camera`` object, so the only difference between the two images is the
back-face-culling switch.

Facing test: a triangle is front-facing when its geometric normal points
towards the eye (``dot(normal, eye_direction) > 0``).  This is the same
right-handed CCW convention the repair uses for its outward test, so a
"repaired outward" closed shell renders correctly and the culling preview
shows exactly the patches that a reversed face would remove.

Rendering is deliberately minimal: flat per-face shading (optionally with a
sampled texture) and a z-buffer.  With culling disabled, back faces are drawn
with a distinct tint, mirroring a typical two-sided modelling viewport.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

from .objio import ObjModel
from .png import write_png

Vec3 = tuple[float, float, float]
RGB = tuple[int, int, int]


@dataclass(frozen=True)
class Camera:
    azimuth: float = 0.6
    elevation: float = 0.35
    width: int = 640
    height: int = 480
    margin: float = 0.08

    def to_dict(self) -> dict:
        return {
            "azimuth": self.azimuth,
            "elevation": self.elevation,
            "width": self.width,
            "height": self.height,
            "margin": self.margin,
        }


@dataclass
class Image:
    width: int
    height: int
    pixels: bytearray            # RGBA, row-major
    stats: dict = field(default_factory=dict)

    def save(self, path: str | Path) -> None:
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        write_png(path, self.width, self.height, bytes(self.pixels), alpha=True)


def _sub(a: Vec3, b: Vec3) -> Vec3:
    return a[0] - b[0], a[1] - b[1], a[2] - b[2]


def _cross(a: Vec3, b: Vec3) -> Vec3:
    return a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]


def _dot(a: Vec3, b: Vec3) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _normalize(v: Vec3) -> Vec3:
    length = (v[0] ** 2 + v[1] ** 2 + v[2] ** 2) ** 0.5
    if length == 0.0:
        return 0.0, 0.0, 0.0
    return v[0] / length, v[1] / length, v[2] / length


def camera_basis(camera: Camera) -> tuple[Vec3, Vec3, Vec3]:
    """Return (eye direction, right, up) unit vectors in world space."""
    ca, sa = math.cos(camera.azimuth), math.sin(camera.azimuth)
    ce, se = math.cos(camera.elevation), math.sin(camera.elevation)
    eye = (sa * ce, se, ca * ce)            # from scene centre towards camera
    right = (ca, 0.0, -sa)
    up = (-sa * se, ce, -ca * se)
    return eye, right, up


@dataclass
class Projection:
    camera: Camera
    center: Vec3
    scale: float
    right: Vec3
    up: Vec3
    eye: Vec3

    def project(self, point: Vec3) -> tuple[float, float]:
        relative = _sub(point, self.center)
        return (
            self.camera.width * 0.5 + _dot(relative, self.right) * self.scale,
            self.camera.height * 0.5 - _dot(relative, self.up) * self.scale,
        )

    def depth(self, point: Vec3) -> float:
        """Larger is closer to the eye."""
        return _dot(_sub(point, self.center), self.eye)


def build_projection(model: ObjModel, camera: Camera) -> Projection:
    bounds = model.bounds()
    if bounds is None:
        center: Vec3 = (0.0, 0.0, 0.0)
        radius = 1.0
    else:
        lows, highs = bounds
        center = tuple((lows[a] + highs[a]) * 0.5 for a in range(3))  # type: ignore[assignment]
        radius = max(
            sum((highs[a] - lows[a]) ** 2 for a in range(3)) ** 0.5 * 0.5,
            1e-6,
        )
    eye, right, up = camera_basis(camera)
    usable = min(camera.width, camera.height) * (1.0 - 2.0 * camera.margin)
    return Projection(
        camera=camera,
        center=center,
        scale=usable / (2.0 * radius),
        right=right,
        up=up,
        eye=eye,
    )


class _Target:
    def __init__(self, width: int, height: int):
        self.width = width
        self.height = height
        self.rgb = bytearray(width * height * 3)
        self.depth = [-math.inf] * (width * height)
        self.face_id = [-1] * (width * height)   # -1 background, 0 culled
        self.culled = 0
        self.empty = 0

    def clear(self, color: RGB) -> None:
        self.rgb[:] = bytes(color) * (self.width * self.height)
        self.depth[:] = [-math.inf] * (self.width * self.height)
        self.face_id[:] = [-1] * (self.width * self.height)
        self.culled = 0
        self.empty = self.width * self.height

    def write(self, index: int, shade: RGB, face_id: int, depth: float,
              culled: bool = False) -> None:
        if depth <= self.depth[index]:
            return
        self.depth[index] = depth
        previous = self.face_id[index]
        if previous == -1:
            self.empty -= 1
        elif previous == 0:
            self.culled -= 1
        self.face_id[index] = 0 if culled else face_id
        if culled:
            self.culled += 1
        base = index * 3
        self.rgb[base] = shade[0]
        self.rgb[base + 1] = shade[1]
        self.rgb[base + 2] = shade[2]


def _sample_texture(images: dict[str, tuple[int, int, list]], material: Optional[str],
                    uv: tuple[float, float], fallback: RGB) -> RGB:
    if not images:
        return fallback
    image = images.get(material or "") or next(iter(images.values()))
    width, height, pixels = image
    if width <= 0 or height <= 0:
        return fallback
    x = int(math.floor(uv[0] * width)) % width
    y = int(math.floor((1.0 - uv[1]) * height)) % height   # OBJ v points up
    return pixels[y * width + x][:3]


def render(
    model: ObjModel,
    camera: Camera,
    cull_backfaces: bool = False,
    front: RGB = (176, 190, 202),
    back: RGB = (122, 74, 86),
    background: RGB = (16, 25, 35),
    culled: Optional[RGB] = None,
    textures: Optional[dict[str, tuple[int, int, list]]] = None,
) -> Image:
    projection = build_projection(model, camera)
    target = _Target(camera.width, camera.height)
    target.clear(background)

    stats = {"front_faces": 0, "back_faces": 0, "degenerate_on_screen": 0}

    for face in model.faces:
        a, b, c = model.triangle(face)
        normal = _cross(_sub(b, a), _sub(c, a))
        if _dot(normal, normal) == 0.0:
            stats["degenerate_on_screen"] += 1
            continue
        normal = _normalize(normal)
        front_facing = _dot(normal, projection.eye) >= 0.0

        pa = projection.project(a)
        pb = projection.project(b)
        pc = projection.project(c)
        depths = [projection.depth(a), projection.depth(b), projection.depth(c)]

        if front_facing:
            stats["front_faces"] += 1
            light = 0.42 + 0.58 * abs(_dot(normal, projection.eye))
            if textures and face.material and face.material in textures:
                uvs = [model.texcoord(corner.vt) for corner in face.corners if corner.vt]
                uv = (
                    sum(item[0] for item in uvs) / len(uvs),
                    sum(item[1] for item in uvs) / len(uvs),
                ) if uvs else (0.0, 0.0)
                base = _sample_texture(textures, face.material, uv, front)
                shade = (
                    min(255, int(base[0] * light)),
                    min(255, int(base[1] * light)),
                    min(255, int(base[2] * light)),
                )
            else:
                shade = tuple(min(255, int(channel * light)) for channel in front)
            _raster(target, pa, pb, pc, depths, shade, face.number)
        else:
            stats["back_faces"] += 1
            if cull_backfaces:
                # Culled back faces leave a hole.  By default the hole shows
                # the background (i.e. what the missing patch exposes); a
                # custom colour makes the footprint stand out.
                _raster(target, pa, pb, pc, depths, culled or background, None)
            else:
                light = 0.30 + 0.35 * abs(_dot(normal, projection.eye))
                shade = tuple(min(255, int(channel * light)) for channel in back)
                _raster(target, pa, pb, pc, depths, shade, face.number)

    pixels = bytearray(camera.width * camera.height * 4)
    pixels[0::4] = target.rgb[0::3]
    pixels[1::4] = target.rgb[1::3]
    pixels[2::4] = target.rgb[2::3]
    pixels[3::4] = b"\xff" * (camera.width * camera.height)

    stats["covered_pixels"] = camera.width * camera.height - target.empty
    stats["background_pixels"] = target.empty
    stats["culled_pixels"] = target.culled
    stats["cull_backfaces"] = cull_backfaces
    return Image(width=camera.width, height=camera.height, pixels=pixels, stats=stats)


def _raster(target: _Target, a: tuple[float, float], b: tuple[float, float],
            c: tuple[float, float], depths: list[float], shade: RGB,
            face_id: Optional[int]) -> None:
    min_x = max(0, int(math.floor(min(a[0], b[0], c[0]))))
    max_x = min(target.width - 1, int(math.ceil(max(a[0], b[0], c[0]))))
    min_y = max(0, int(math.floor(min(a[1], b[1], c[1]))))
    max_y = min(target.height - 1, int(math.ceil(max(a[1], b[1], c[1]))))
    area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
    if area == 0.0 or min_x > max_x or min_y > max_y:
        return
    inverse_area = 1.0 / area
    for y in range(min_y, max_y + 1):
        py = y + 0.5
        for x in range(min_x, max_x + 1):
            px = x + 0.5
            w0 = ((b[0] - px) * (c[1] - py) - (b[1] - py) * (c[0] - px)) * inverse_area
            w1 = ((c[0] - px) * (a[1] - py) - (c[1] - py) * (a[0] - px)) * inverse_area
            w2 = 1.0 - w0 - w1
            if w0 < 0.0 or w1 < 0.0 or w2 < 0.0:
                continue
            depth = w0 * depths[0] + w1 * depths[1] + w2 * depths[2]
            target.write(y * target.width + x, shade,
                         face_id if face_id is not None else 0,
                         depth, culled=face_id is None)


def render_pair(model: ObjModel, camera: Camera, **kwargs) -> tuple[Image, Image]:
    """Render with and without back-face culling using the exact same camera."""
    without = render(model, camera, cull_backfaces=False, **kwargs)
    with_ = render(model, camera, cull_backfaces=True, **kwargs)
    return without, with_


def side_by_side(left: Image, right: Image, gap: int = 8,
                 background: tuple[int, int, int, int] = (16, 25, 35, 255),
                 ) -> Image:
    width = left.width + gap + right.width
    height = max(left.height, right.height)
    pixels = bytearray(bytes(background) * (width * height))
    for column, image in ((0, left), (left.width + gap, right)):
        for row in range(image.height):
            source = row * image.width * 4
            target = (row * width + column) * 4
            pixels[target:target + image.width * 4] = image.pixels[source:source + image.width * 4]
    return Image(width=width, height=height, pixels=pixels, stats={
        "left": left.stats,
        "right": right.stats,
    })
