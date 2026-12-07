"""Project material color table loading.

Two equivalent JSON shapes are accepted::

    {
      "background_id": 0,
      "materials": [
        {"id": 0, "name": "background", "rgb": [128, 128, 128]},
        {"id": 1, "name": "metal",      "rgb": [255, 0, 0]},
      ]
    }

or the compact list / name form::

    [
      {"id": 1, "name": "metal", "rgb": "#ff0000"},
      {"name": "wood", "rgb": [0, 200, 0]}   // id auto-assigned
    ]

Background id defaults to 0. Ids must be unique integers in 0..254 (255 is
reserved for the pending marker). Colors must be unique too — a marker map
cannot map one color to two materials.
"""

from __future__ import annotations

import json
from dataclasses import dataclass

MAX_ID = 254
PENDING_ID = 255


class PaletteError(Exception):
    """Raised when the color table file is invalid."""


@dataclass(frozen=True)
class Material:
    id: int
    name: str
    rgb: tuple[int, int, int]


@dataclass
class Palette:
    materials: list[Material]
    background_id: int

    def __post_init__(self) -> None:
        ids = {m.id for m in self.materials}
        if self.background_id not in ids:
            raise PaletteError(
                f"background_id {self.background_id} is not present in the material list"
            )

    @property
    def by_id(self) -> dict[int, Material]:
        return {m.id: m for m in self.materials}

    @property
    def exact_index(self) -> dict[tuple[int, int, int], int]:
        return {m.rgb: m.id for m in self.materials}


def _parse_color(value, where: str) -> tuple[int, int, int]:
    if isinstance(value, str):
        text = value.strip()
        if text.startswith("#"):
            text = text[1:]
        if len(text) == 3:
            text = "".join(ch * 2 for ch in text)
        if len(text) != 6:
            raise PaletteError(f"{where}: hex color must be #rrggbb, got {value!r}")
        try:
            number = int(text, 16)
        except ValueError as exc:
            raise PaletteError(f"{where}: invalid hex color {value!r}") from exc
        return (number >> 16 & 0xFF, number >> 8 & 0xFF, number & 0xFF)
    if isinstance(value, (list, tuple)) and len(value) == 3:
        channels = []
        for channel in value:
            if not isinstance(channel, int) or not 0 <= channel <= 255:
                raise PaletteError(f"{where}: RGB channels must be integers 0..255, got {value!r}")
            channels.append(channel)
        return (channels[0], channels[1], channels[2])
    raise PaletteError(f"{where}: color must be #rrggbb or [r, g, b], got {value!r}")


def load_palette(path: str, background_id: int | None = None) -> Palette:
    with open(path, "r", encoding="utf-8") as handle:
        try:
            data = json.load(handle)
        except json.JSONDecodeError as exc:
            raise PaletteError(f"{path}: invalid JSON: {exc}") from exc

    if isinstance(data, dict) and "materials" in data:
        entries = data["materials"]
        file_background = data.get("background_id", 0)
    elif isinstance(data, list):
        entries = data
        file_background = 0
    else:
        raise PaletteError(
            f"{path}: expected a list of materials or an object with a 'materials' array"
        )
    if not isinstance(entries, list) or not entries:
        raise PaletteError(f"{path}: material list is empty or malformed")
    if background_id is None:
        if not isinstance(file_background, int):
            raise PaletteError(f"{path}: background_id must be an integer")
        background_id = file_background

    materials: list[Material] = []
    seen_ids: set[int] = set()
    seen_colors: set[tuple[int, int, int]] = set()
    auto_id = 0
    for index, entry in enumerate(entries):
        where = f"{path}: material[{index}]"
        if not isinstance(entry, dict) or "rgb" not in entry:
            raise PaletteError(f"{where}: each material needs an 'rgb' field")
        color = _parse_color(entry["rgb"], where)
        if color in seen_colors:
            raise PaletteError(f"{where}: duplicate color {color}, each color needs one id")
        seen_colors.add(color)

        if "id" in entry:
            mat_id = entry["id"]
            if not isinstance(mat_id, int) or not 0 <= mat_id <= MAX_ID:
                raise PaletteError(f"{where}: id must be an integer in 0..{MAX_ID}")
        else:
            while auto_id in seen_ids:
                auto_id += 1
            mat_id = auto_id
        if mat_id in seen_ids:
            raise PaletteError(f"{where}: duplicate id {mat_id}")
        seen_ids.add(mat_id)
        name = str(entry.get("name", f"material_{mat_id}"))
        materials.append(Material(mat_id, name, color))

    materials.sort(key=lambda m: m.id)
    return Palette(materials, background_id)
