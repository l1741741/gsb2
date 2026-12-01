"""带坐标的色块表读取。

支持两种表格格式（内容等价）：

JSON::

    {
      "chart_id": "museum-card-24",
      "coordinate_origin": "top-left",
      "patches": [
        {"id": "P01", "name": "Dark Skin",
         "reference": "#735244",
         "rect": [120, 80, 72, 72],
         "role": "fit"}
      ]
    }

CSV（首行表头，列顺序不限）::

    id,name,reference,x,y,w,h,role
    P01,Dark Skin,#735244,120,80,72,72,fit

``role``:
- ``fit``（默认）：可用时参与校正参数拟合；
- ``holdout``：保留色块，**永远不参与拟合**，只用于校正后误差检查
  （参考照与后续批次照片都用它检验泛化/漂移）。

坐标约定见 :data:`colorcal.CONVENTIONS`。
"""
from __future__ import annotations

import csv
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

VALID_ROLES = ("fit", "holdout")


class ChartError(ValueError):
    """色块表内容不合法。"""


@dataclass(frozen=True)
class Patch:
    """一个色块的定义：编号、名称、参考色、外接矩形、角色。"""

    id: str
    name: str
    reference: tuple[int, int, int]
    rect: tuple[int, int, int, int]  # x, y, w, h
    role: str = "fit"
    note: str = ""

    @property
    def x(self) -> int:
        return self.rect[0]

    @property
    def y(self) -> int:
        return self.rect[1]

    @property
    def w(self) -> int:
        return self.rect[2]

    @property
    def h(self) -> int:
        return self.rect[3]

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "reference": "#%02X%02X%02X" % self.reference,
            "reference_rgb": list(self.reference),
            "rect": list(self.rect),
            "role": self.role,
            "note": self.note,
        }


@dataclass(frozen=True)
class Chart:
    chart_id: str
    patches: tuple[Patch, ...]
    source: Path | None = None
    coordinate_origin: str = "top-left"

    def by_id(self, patch_id: str) -> Patch:
        for p in self.patches:
            if p.id == patch_id:
                return p
        raise KeyError(patch_id)

    @property
    def fit_patches(self) -> tuple[Patch, ...]:
        return tuple(p for p in self.patches if p.role == "fit")

    @property
    def holdout_patches(self) -> tuple[Patch, ...]:
        return tuple(p for p in self.patches if p.role == "holdout")

    def to_dict(self) -> dict[str, Any]:
        return {
            "chart_id": self.chart_id,
            "coordinate_origin": self.coordinate_origin,
            "source": str(self.source) if self.source else None,
            "patches": [p.to_dict() for p in self.patches],
        }


def parse_reference_color(value: Any, patch_id: str = "?") -> tuple[int, int, int]:
    """把 ``#RRGGBB`` / ``#RGB`` / [r,g,b] / {r,g,b} 解析为 0..255 整数三元组。"""
    if isinstance(value, str):
        s = value.strip()
        if s.startswith("#"):
            s = s[1:]
        try:
            if len(s) == 6:
                rgb = tuple(int(s[i : i + 2], 16) for i in (0, 2, 4))
            elif len(s) == 3:
                rgb = tuple(int(c * 2, 16) for c in s)
            else:
                raise ValueError
        except ValueError as exc:
            raise ChartError(
                f"色块 {patch_id}: 无法解析参考颜色 {value!r}（应为 '#RRGGBB'）"
            ) from exc
    elif isinstance(value, (list, tuple)):
        if len(value) != 3:
            raise ChartError(f"色块 {patch_id}: 参考颜色数组必须有 3 个通道，得到 {value!r}")
        try:
            rgb = tuple(int(round(float(v))) for v in value)  # type: ignore[assignment]
        except (TypeError, ValueError) as exc:
            raise ChartError(f"色块 {patch_id}: 参考颜色含非数值 {value!r}") from exc
    elif isinstance(value, dict) and {"r", "g", "b"} <= set(value):
        rgb = (int(round(float(value["r"]))), int(round(float(value["g"]))),
               int(round(float(value["b"]))))
    else:
        raise ChartError(
            f"色块 {patch_id}: 不支持的参考颜色写法 {value!r}（支持 '#RRGGBB' 或 [r,g,b]）"
        )
    if any(c < 0 or c > 255 for c in rgb):
        raise ChartError(f"色块 {patch_id}: 参考颜色通道必须在 0..255，得到 {rgb}")
    return rgb  # type: ignore[return-value]


def _parse_rect(value: Any, patch_id: str) -> tuple[int, int, int, int]:
    if isinstance(value, dict):
        try:
            x = value.get("x", value.get("left"))
            y = value.get("y", value.get("top"))
            w = value.get("w", value.get("width"))
            h = value.get("h", value.get("height"))
            rect = (int(x), int(y), int(w), int(h))
        except (TypeError, ValueError) as exc:
            raise ChartError(f"色块 {patch_id}: rect 字段不合法 {value!r}") from exc
    elif isinstance(value, (list, tuple)):
        if len(value) != 4:
            raise ChartError(f"色块 {patch_id}: rect 必须是 [x,y,w,h]，得到 {value!r}")
        try:
            rect = tuple(int(round(float(v))) for v in value)  # type: ignore[assignment]
        except (TypeError, ValueError) as exc:
            raise ChartError(f"色块 {patch_id}: rect 含非数值 {value!r}") from exc
    elif isinstance(value, str):
        parts = value.replace("[", "").replace("]", "").replace("(", "").replace(")", "")
        parts = [p.strip() for p in parts.replace(",", " ").split() if p.strip()]
        if len(parts) != 4:
            raise ChartError(f"色块 {patch_id}: rect 字符串必须是 4 个数，得到 {value!r}")
        rect = tuple(int(round(float(p))) for p in parts)  # type: ignore[assignment]
    else:
        raise ChartError(f"色块 {patch_id}: 缺少合法 rect（[x,y,w,h]），得到 {value!r}")
    x, y, w, h = rect
    if x < 0 or y < 0:
        raise ChartError(f"色块 {patch_id}: 坐标 x/y 不能为负（{rect}）")
    if w <= 0 or h <= 0:
        raise ChartError(f"色块 {patch_id}: 宽高必须为正（{rect}）")
    return rect  # type: ignore[return-value]


def _parse_patch_dict(raw: dict[str, Any], index: int) -> Patch:
    if not isinstance(raw, dict):
        raise ChartError(f"第 {index + 1} 个色块不是对象: {raw!r}")
    patch_id = str(raw.get("id", raw.get("patch_id", "")).strip())
    if not patch_id:
        raise ChartError(f"第 {index + 1} 个色块缺少 id")
    name = str(raw.get("name", patch_id)).strip() or patch_id

    if "reference" in raw:
        reference = parse_reference_color(raw["reference"], patch_id)
    else:
        reference = parse_reference_color(
            [raw.get("r"), raw.get("g"), raw.get("b")], patch_id
        )

    if "rect" in raw:
        rect = _parse_rect(raw["rect"], patch_id)
    else:
        rect = _parse_rect(
            {"x": raw.get("x"), "y": raw.get("y"),
             "w": raw.get("w", raw.get("width")), "h": raw.get("h", raw.get("height"))},
            patch_id,
        )

    role = str(raw.get("role", "fit")).strip().lower()
    # 兼容 {"holdout": true} / {"fit": false} 写法
    if "holdout" in raw and isinstance(raw["holdout"], bool):
        role = "holdout" if raw["holdout"] else "fit"
    if role not in VALID_ROLES:
        raise ChartError(f"色块 {patch_id}: role 只能是 {VALID_ROLES}，得到 {role!r}")

    note = str(raw.get("note", "")).strip()
    return Patch(id=patch_id, name=name, reference=reference, rect=rect, role=role, note=note)


def _load_json(path: Path) -> Chart:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ChartError(f"色块表 JSON 解析失败 {path}: {exc}") from exc
    if not isinstance(data, dict) or "patches" not in data:
        raise ChartError(f"色块表 {path} 顶层必须是含 'patches' 数组的对象")
    raw_patches = data["patches"]
    if not isinstance(raw_patches, list) or not raw_patches:
        raise ChartError(f"色块表 {path} 的 patches 必须是非空数组")
    patches = tuple(_parse_patch_dict(p, i) for i, p in enumerate(raw_patches))
    return _finalize(patches, str(data.get("chart_id", path.stem)),
                     str(data.get("coordinate_origin", "top-left")), path)


def _load_csv(path: Path) -> Chart:
    try:
        with path.open("r", encoding="utf-8-sig", newline="") as fh:
            rows = list(csv.DictReader(fh))
    except OSError as exc:
        raise ChartError(f"无法读取色块表 {path}: {exc}") from exc
    if not rows:
        raise ChartError(f"色块表 CSV {path} 没有数据行")
    patches: list[Patch] = []
    for i, row in enumerate(rows):
        lowered = {k.strip().lower() if k else k: (v.strip() if isinstance(v, str) else v)
                   for k, v in row.items()}
        if not lowered.get("id"):
            continue  # 跳过空行
        raw: dict[str, Any] = {
            "id": lowered.get("id"),
            "name": lowered.get("name") or lowered.get("名称") or "",
            "role": lowered.get("role") or lowered.get("角色") or "fit",
            "note": lowered.get("note") or lowered.get("备注") or "",
        }
        if lowered.get("reference"):
            raw["reference"] = lowered["reference"]
        elif lowered.get("ref"):
            raw["reference"] = lowered["ref"]
        else:
            raw["reference"] = "#%s%s%s" % (
                _csv_hex(lowered.get("r")), _csv_hex(lowered.get("g")),
                _csv_hex(lowered.get("b")))
        if lowered.get("rect"):
            raw["rect"] = lowered["rect"]
        else:
            raw["x"] = lowered.get("x")
            raw["y"] = lowered.get("y")
            raw["w"] = lowered.get("w") or lowered.get("width")
            raw["h"] = lowered.get("h") or lowered.get("height")
        patches.append(_parse_patch_dict(raw, i))
    if not patches:
        raise ChartError(f"色块表 CSV {path} 未解析出任何色块")
    return _finalize(tuple(patches), path.stem, "top-left", path)


def _csv_hex(value: Any) -> str:
    if value is None or value == "":
        return "00"
    return "%02X" % int(float(value))


def _finalize(patches: tuple[Patch, ...], chart_id: str, origin: str,
              path: Path) -> Chart:
    ids = [p.id for p in patches]
    duplicates = {pid for pid in ids if ids.count(pid) > 1}
    if duplicates:
        raise ChartError(f"色块 id 重复: {sorted(duplicates)}")
    if origin != "top-left":
        raise ChartError(f"仅支持 coordinate_origin='top-left'，得到 {origin!r}")
    return Chart(chart_id=chart_id, patches=patches, source=path,
                 coordinate_origin="top-left")


def load_chart(path: str | Path) -> Chart:
    """按扩展名加载色块表（.json / .csv）。"""
    p = Path(path)
    if not p.exists():
        raise ChartError(f"色块表不存在: {p}")
    suffix = p.suffix.lower()
    if suffix == ".json":
        return _load_json(p)
    if suffix in (".csv", ".tsv"):
        if suffix == ".tsv":
            # TSV 按制表符解析：临时用 csv 模块的 delimiter
            return _load_delimited(p, delimiter="\t")
        return _load_csv(p)
    raise ChartError(f"不支持的色块表格式 {p.suffix}（请用 .json 或 .csv）")


def _load_delimited(path: Path, delimiter: str) -> Chart:
    # 与 _load_csv 相同逻辑，仅分隔符不同
    try:
        with path.open("r", encoding="utf-8-sig", newline="") as fh:
            rows = list(csv.DictReader(fh, delimiter=delimiter))
    except OSError as exc:
        raise ChartError(f"无法读取色块表 {path}: {exc}") from exc
    if not rows:
        raise ChartError(f"色块表 {path} 没有数据行")
    patches = []
    for i, row in enumerate(rows):
        lowered = {k.strip().lower() if k else k: (v.strip() if isinstance(v, str) else v)
                   for k, v in row.items()}
        if not lowered.get("id"):
            continue
        raw = {
            "id": lowered.get("id"),
            "name": lowered.get("name") or "",
            "role": lowered.get("role") or "fit",
            "reference": lowered.get("reference") or "#%02X%02X%02X" % (
                int(float(lowered.get("r") or 0)), int(float(lowered.get("g") or 0)),
                int(float(lowered.get("b") or 0))),
            "rect": lowered.get("rect") or [
                lowered.get("x"), lowered.get("y"),
                lowered.get("w") or lowered.get("width"),
                lowered.get("h") or lowered.get("height")],
        }
        patches.append(_parse_patch_dict(raw, i))
    return _finalize(tuple(patches), path.stem, "top-left", path)


def write_chart_json(chart: Chart, path: str | Path) -> Path:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(chart.to_dict(), ensure_ascii=False, indent=2),
                 encoding="utf-8")
    return p


def write_chart_csv(chart: Chart, path: str | Path) -> Path:
    """把色块表写成带坐标的 CSV（与 load_chart 读取格式一致）。"""
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    with p.open("w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.writer(fh)
        writer.writerow(["id", "name", "reference", "x", "y", "w", "h",
                         "role", "note"])
        for patch in chart.patches:
            writer.writerow([patch.id, patch.name,
                             "#%02X%02X%02X" % patch.reference,
                             *patch.rect, patch.role, patch.note])
    return p
