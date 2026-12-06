"""JSON 布板图的加载、归一与校验。"""

import json

from .geometry import (
    FIRST_PIXELS,
    SCANS,
    GeometryError,
    PanelGeometry,
    normalize_rotation,
)

VALID_COLOR_ORDERS = ("RGB", "GRB")


class LayoutError(ValueError):
    """布板图校验失败，errors 内为全部错误（不是只报第一条）。"""

    def __init__(self, errors):
        self.errors = list(errors)
        super().__init__("；".join(self.errors))


def _as_int(value, what, errors, ctx):
    if isinstance(value, bool) or not isinstance(value, int):
        errors.append(f"{ctx}: {what} 必须是整数，收到 {value!r}")
        return None
    return value


def _in_range(value, lo, hi, what, errors, ctx):
    if value is None:
        return False
    if not (lo <= value <= hi):
        errors.append(f"{ctx}: {what}={value} 超出允许范围 [{lo}, {hi}]")
        return False
    return True


class Chain:
    def __init__(self, chain_id, brightness_max, color_order):
        self.chain_id = chain_id
        self.brightness_max = brightness_max
        self.color_order = color_order


class Panel:
    def __init__(self, spec, index):
        self.spec = spec
        self.index = index
        self.id = spec.get("id", f"panel#{index}")
        self.x = spec["x"]
        self.y = spec["y"]
        self.sx = spec["sx"]
        self.sy = spec["sy"]
        self.pw = spec["panel_width"]
        self.ph = spec["panel_height"]
        self.rotation = normalize_rotation(spec["rotation"])
        self.first_pixel = spec["first_pixel"]
        self.scan = spec["scan"]
        self.chain_id = spec["chain"]
        self.chain_position = spec["chain_position"]
        self.receiver = spec["receiver"]
        self.geom = PanelGeometry(
            self.pw, self.ph, self.rotation, self.first_pixel, self.scan
        )

    def to_manifest(self):
        return {
            "id": self.id,
            "x": self.x,
            "y": self.y,
            "panel_width": self.pw,
            "panel_height": self.ph,
            "rotation": self.rotation,
            "first_pixel": self.first_pixel,
            "scan": self.scan,
            "source": {"x": self.sx, "y": self.sy, "width": self.pw, "height": self.ph},
            "chain": self.chain_id,
            "chain_position": self.chain_position,
            "receiver": self.receiver,
        }


class Layout:
    def __init__(self, raw, source_width, source_height):
        self.raw = raw
        self.source_width = source_width
        self.source_height = source_height
        self.wall_width = raw["wall_width"]
        self.wall_height = raw["wall_height"]
        self.chains = {}
        self.panels = []
        self.errors = []
        self.warnings = []
        self._load()
        if self.errors:
            raise LayoutError(self.errors)

    def _load(self):
        errors, warnings = self.errors, self.warnings
        raw = self.raw

        chains_raw = raw.get("chains")
        if not isinstance(chains_raw, list) or not chains_raw:
            raise LayoutError(["chains 必须是非空数组"])

        for i, ch in enumerate(chains_raw):
            cid = ch.get("id")
            ctx = f"chains[{i}]"
            if not isinstance(cid, str) or not cid:
                errors.append(f"{ctx}: id 必须是非空字符串")
                continue
            if cid in self.chains:
                errors.append(f"{ctx}: 链 id 重复 {cid!r}")
                continue
            cap = _as_int(ch.get("brightness_max", 255), "brightness_max", errors, ctx)
            if cap is not None:
                _in_range(cap, 0, 255, "brightness_max", errors, ctx)
            order = ch.get("color_order", "RGB")
            if order not in VALID_COLOR_ORDERS:
                errors.append(f"{ctx}: color_order 必须是 RGB 或 GRB，收到 {order!r}")
            self.chains[cid] = Chain(cid, cap if cap is not None else 255, order)

        panels_raw = raw.get("panels")
        if not isinstance(panels_raw, list) or not panels_raw:
            errors.append("panels 必须是非空数组")
            return

        seen_positions = {}
        occupied = {}
        for i, spec in enumerate(panels_raw):
            ctx = f"panels[{i}](id={spec.get('id', '?')})"
            ok = True
            for key in (
                "x", "y", "sx", "sy", "panel_width", "panel_height",
                "rotation", "first_pixel", "scan", "chain", "chain_position", "receiver",
            ):
                if key not in spec:
                    errors.append(f"{ctx}: 缺少字段 {key}")
                    ok = False
            if not ok:
                continue

            ints = {}
            for key in ("x", "y", "sx", "sy", "panel_width", "panel_height", "chain_position"):
                ints[key] = _as_int(spec.get(key), key, errors, ctx)
            if any(v is None for v in ints.values()):
                continue

            for key in ("panel_width", "panel_height"):
                if not _in_range(ints[key], 1, 100000, key, errors, ctx):
                    ok = False
            for key in ("x", "y"):
                if not _in_range(ints[key], 0, 1000000, key, errors, ctx):
                    ok = False
            for key in ("sx", "sy"):
                if not _in_range(ints[key], 0, 1000000, key, errors, ctx):
                    ok = False
            _in_range(ints["chain_position"], 1, 1000000, "chain_position", errors, ctx)

            try:
                rotation = normalize_rotation(spec["rotation"])
            except GeometryError as exc:
                errors.append(f"{ctx}: {exc}")
                ok = False
                rotation = 0
            if spec["first_pixel"] not in FIRST_PIXELS:
                errors.append(f"{ctx}: first_pixel 非法 {spec['first_pixel']!r}")
                ok = False
            if spec["scan"] not in SCANS:
                errors.append(f"{ctx}: scan 非法 {spec['scan']!r}")
                ok = False

            cid = spec["chain"]
            if cid not in self.chains:
                errors.append(f"{ctx}: 引用了未定义的链 {cid!r}")
                ok = False

            if not ok:
                continue

            # 源画面裁剪区越界
            sx, sy, pw, ph = ints["sx"], ints["sy"], ints["panel_width"], ints["panel_height"]
            if sx + pw > self.source_width or sy + ph > self.source_height:
                errors.append(
                    f"{ctx}: 源画面裁剪区 ({sx},{sy},{pw}x{ph}) 越出素材 "
                    f"{self.source_width}x{self.source_height}"
                )

            try:
                panel = Panel({**spec, "rotation": rotation}, i)
            except GeometryError as exc:
                errors.append(f"{ctx}: {exc}")
                continue
            self.panels.append(panel)

            # 链上序号冲突
            key = (cid, ints["chain_position"])
            if key in seen_positions:
                errors.append(
                    f"{ctx}: 链 {cid!r} 上序号 {ints['chain_position']} 与 "
                    f"{seen_positions[key]} 冲突"
                )
            else:
                seen_positions[key] = panel.id

            # 墙面重复占位 / 越界（逐像素检测，非仅外接矩形）
            fw, fh = panel.geom.fw, panel.geom.fh
            x0, y0 = ints["x"], ints["y"]
            if x0 < 0 or y0 < 0 or x0 + fw > self.wall_width or y0 + fh > self.wall_height:
                errors.append(
                    f"{ctx}: 板上墙足迹 ({x0},{y0},{fw}x{fh}) 越出墙面 "
                    f"{self.wall_width}x{self.wall_height}"
                )
            for ly in range(fh):
                for lx in range(fw):
                    cell = (x0 + lx, y0 + ly)
                    if cell in occupied:
                        errors.append(
                            f"{ctx}: 墙面像素 {cell} 与板 {occupied[cell]} 重复占位"
                        )
                        break
                else:
                    continue
                break
            else:
                for ly in range(fh):
                    for lx in range(fw):
                        occupied[(x0 + lx, y0 + ly)] = panel.id

        # 链上序号连续性提示（仅警告）
        by_chain = {}
        for p in self.panels:
            by_chain.setdefault(p.chain_id, []).append(p)
        for cid, plist in by_chain.items():
            positions = sorted(p.chain_position for p in plist)
            expected = list(range(1, len(positions) + 1))
            if positions != expected:
                warnings.append(
                    f"链 {cid!r} 的板序号为 {positions}，不是从 1 开始的连续序号"
                )

        # 每条链上的接收卡名称必须一致
        chain_receivers = {}
        for p in self.panels:
            prev = chain_receivers.setdefault(p.chain_id, p.receiver)
            if prev != p.receiver:
                errors.append(
                    f"链 {p.chain_id!r} 上出现了不同接收卡：{prev!r} 与 {p.receiver!r}"
                )

        # 同一接收卡名被多条链使用时给出顺序（manifest 按 receiver_order 排序）
        self.receiver_order = raw.get("receiver_order")
        if self.receiver_order is None:
            names = sorted({p.receiver for p in self.panels})
            self.receiver_order = names
        else:
            known = {p.receiver for p in self.panels}
            unknown = [r for r in self.receiver_order if r not in known]
            if unknown:
                errors.append(f"receiver_order 引用了不存在的接收卡：{unknown}")
            missing = [r for r in known if r not in self.receiver_order]
            if missing:
                errors.append(f"receiver_order 缺少接收卡：{missing}")

        self.ordered_panels = sorted(
            self.panels, key=lambda p: (p.chain_id, p.chain_position)
        )


def load_layout(path, source_width, source_height):
    with open(path, "r", encoding="utf-8") as f:
        raw = json.load(f)
    if not isinstance(raw, dict):
        raise LayoutError(["布板图根节点必须是 JSON 对象"])
    for key in ("wall_width", "wall_height", "chains", "panels"):
        if key not in raw:
            raise LayoutError([f"布板图缺少顶层字段 {key}"])
    if not isinstance(raw["wall_width"], int) or not isinstance(raw["wall_height"], int):
        raise LayoutError(["wall_width / wall_height 必须是整数"])
    return Layout(raw, source_width, source_height)
