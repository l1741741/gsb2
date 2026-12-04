"""输入清单与运行计划。

三种指定输入的方式：

1. CSV 清单（推荐，可表达“底片 → 校准组”的对应关系），首行表头：
   ``path,role,group[,invert]``
   - role 取 ``negative`` / ``dark`` / ``light``
     （也接受 ``neg``/``dark_field``/``flat`` 以及中文 ``底片``/``暗场``/``亮场``）；
   - group 可省略，默认 ``default``；同一组的暗场/亮场/底片尺寸必须一致；
   - path 相对于清单文件所在目录解析。

2. JSON 清单::

       {
         "groups": {"g1": {"dark": ["d1.png"], "light": ["l1.png"]}},
         "negatives": [{"path": "n1.png", "group": "g1"}]
       }

3. 命令行直接给 ``--negative/--dark/--light``（可多次、可含通配符），
   全部归入名为 ``default`` 的组。
"""

from __future__ import annotations

import csv
import glob
import json
from dataclasses import dataclass, field
from pathlib import Path

from .errors import ConfigError

ROLE_ALIASES = {
    "negative": "negative", "neg": "negative", "film": "negative",
    "底片": "negative", "负片": "negative", "底片扫描": "negative",
    "dark": "dark", "darkfield": "dark", "dark_field": "dark",
    "darkframe": "dark", "暗场": "dark", "暗场图": "dark", "暗": "dark",
    "light": "light", "bright": "light", "flat": "light",
    "flatfield": "light", "flat_field": "light",
    "亮场": "light", "亮场图": "light", "平场": "light", "亮": "light",
}


@dataclass
class CalibGroup:
    name: str
    dark: list[Path] = field(default_factory=list)
    light: list[Path] = field(default_factory=list)


@dataclass
class NegativeJob:
    source: Path
    group: str
    invert: bool | None = None  # 清单级覆盖；None 表示跟随全局 --invert


@dataclass
class Plan:
    groups: dict[str, CalibGroup]
    jobs: list[NegativeJob]
    manifest_path: Path | None = None

    def all_inputs(self) -> list[Path]:
        paths: list[Path] = []
        for g in self.groups.values():
            paths.extend(g.dark)
            paths.extend(g.light)
        paths.extend(j.source for j in self.jobs)
        seen: set[Path] = set()
        unique: list[Path] = []
        for p in paths:
            rp = p.resolve()
            if rp not in seen:
                seen.add(rp)
                unique.append(p)
        return unique


@dataclass
class RunOptions:
    output_dir: Path
    invert: bool = False
    problem_policy: str = "keep"          # keep | inpaint
    inpaint_iterations: int = 256
    flat_min_ratio: float = 0.03          # flat < ratio*R → 低平场信号
    flat_min_abs: float = 0.002           # 归一化绝对下限
    sat_frac: float = 1.0                # 达到 max*sat_frac 视为饱和
    edge_margin: int = -1                # -1=自动(约 2% 短边, 至少 4px)；0=关闭
    edge_flat_ratio: float = 0.35        # 边缘带内 flat < ratio*R → 缺边
    black_pct: float = 0.5                # 反相组内黑位点百分位（反相域）
    white_pct: float = 99.5               # 反相组内白位点百分位
    neg_black_dn: int | None = None       # 强制黑白点：底片域 DN（映射到正片黑）
    neg_white_dn: int | None = None       # 强制黑白点：底片域 DN（映射到正片白）
    preview: bool = False
    overwrite_reports: bool = True        # 允许覆盖本工具上次生成的报告
    align_light_gain: bool = True


def expand_paths(tokens: list[str | Path]) -> list[Path]:
    """把命令行参数展开为文件列表：支持通配符、目录（取其中 PNG）。"""
    result: list[Path] = []
    seen: set[Path] = set()
    for token in tokens:
        s = str(token)
        matches: list[str]
        if any(ch in s for ch in "*?["):
            matches = sorted(glob.glob(s))
            if not matches:
                raise ConfigError(f"通配符没有匹配到任何文件: {s}")
        else:
            p = Path(s)
            if p.is_dir():
                matches = sorted(
                    str(q) for q in p.iterdir()
                    if q.is_file() and q.suffix.lower() == ".png"
                )
                if not matches:
                    raise ConfigError(f"目录中没有 PNG 文件: {p}")
            else:
                matches = [s]
        for m in matches:
            p = Path(m)
            rp = p.resolve()
            if rp not in seen:
                seen.add(rp)
                result.append(p)
    return result


def _resolve(base_dir: Path, value: str) -> Path:
    p = Path(value)
    return p if p.is_absolute() else (base_dir / p)


def load_manifest(path: str | Path) -> Plan:
    """读取 CSV/JSON 清单并构造 Plan；做基本的存在性与角色校验。"""
    mp = Path(path)
    if not mp.is_file():
        raise ConfigError(f"清单文件不存在: {mp}")
    base = mp.parent.resolve()
    suffix = mp.suffix.lower()

    groups: dict[str, CalibGroup] = {}
    jobs: list[NegativeJob] = []

    def get_group(name: str) -> CalibGroup:
        name = name.strip() or "default"
        if name not in groups:
            groups[name] = CalibGroup(name=name)
        return groups[name]

    if suffix == ".json":
        try:
            data = json.loads(mp.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            raise ConfigError(f"JSON 清单解析失败: {exc}") from exc
        if not isinstance(data, dict):
            raise ConfigError("JSON 清单顶层必须是对象")
        for gname, gdata in (data.get("groups") or {}).items():
            g = get_group(str(gname))
            for key, attr in (("dark", "dark"), ("light", "light")):
                for item in gdata.get(key, []) or []:
                    setattr(g, attr, getattr(g, attr) + [_resolve(base, str(item))])
        for item in data.get("negatives", []) or []:
            if isinstance(item, str):
                src, gname, inv = item, "default", None
            else:
                src = item["path"]
                gname = str(item.get("group", "default"))
                inv = item.get("invert")
                if inv is not None:
                    inv = bool(inv)
            jobs.append(NegativeJob(
                source=_resolve(base, str(src)),
                group=gname.strip() or "default",
                invert=inv,
            ))
    elif suffix == ".csv":
        with mp.open("r", encoding="utf-8-sig", newline="") as fh:
            reader = csv.DictReader(fh)
            if reader.fieldnames is None:
                raise ConfigError("CSV 清单缺少表头（至少需要 path,role 列）")
            headers = {h.strip().lower() for h in reader.fieldnames if h}
            if "path" not in headers or "role" not in headers:
                raise ConfigError("CSV 清单表头必须包含 path 和 role 两列")
            for lineno, row in enumerate(reader, start=2):
                if not row or not any((v or "").strip() for v in row.values()):
                    continue  # 跳过空行
                raw_role = (row.get("role") or "").strip().lower()
                role = ROLE_ALIASES.get(raw_role)
                if role is None:
                    raise ConfigError(
                        f"CSV 第 {lineno} 行 role 无法识别: {raw_role!r}；"
                        "应为 negative/dark/light（或 底片/暗场/亮场）"
                    )
                raw_path = (row.get("path") or "").strip()
                if not raw_path:
                    raise ConfigError(f"CSV 第 {lineno} 行 path 为空")
                gname = (row.get("group") or "default").strip() or "default"
                p = _resolve(base, raw_path)
                inv_raw = (row.get("invert") or "").strip().lower()
                inv = None
                if inv_raw:
                    if inv_raw in ("1", "true", "yes", "y", "是"):
                        inv = True
                    elif inv_raw in ("0", "false", "no", "n", "否"):
                        inv = False
                    else:
                        raise ConfigError(
                            f"CSV 第 {lineno} 行 invert 取值无效: {inv_raw!r}"
                        )
                g = get_group(gname)
                if role == "dark":
                    g.dark.append(p)
                elif role == "light":
                    g.light.append(p)
                else:
                    jobs.append(NegativeJob(source=p, group=gname, invert=inv))
    else:
        raise ConfigError(
            f"不支持的清单格式 {suffix}（请使用 .csv 或 .json）: {mp}"
        )

    _validate_plan(plan_groups=groups, jobs=jobs)
    return Plan(groups=groups, jobs=jobs, manifest_path=mp.resolve())


def build_cli_plan(negative_tokens: list[str], dark_tokens: list[str],
                   light_tokens: list[str], group_name: str = "default") -> Plan:
    """命令行直传模式：所有文件归入同一个组。"""
    if not negative_tokens:
        raise ConfigError("至少需要一张底片（--negative）")
    if not dark_tokens:
        raise ConfigError("至少需要一张暗场（--dark）")
    if not light_tokens:
        raise ConfigError("至少一张亮场（--light）")
    negatives = expand_paths(negative_tokens)
    darks = expand_paths(dark_tokens)
    lights = expand_paths(light_tokens)
    g = CalibGroup(name=group_name, dark=darks, light=lights)
    jobs = [NegativeJob(source=p, group=group_name) for p in negatives]
    _validate_plan(plan_groups={group_name: g}, jobs=jobs)
    return Plan(groups={group_name: g}, jobs=jobs)


def _validate_plan(plan_groups: dict[str, CalibGroup],
                   jobs: list[NegativeJob]) -> None:
    if not jobs:
        raise ConfigError("清单中没有任何底片（role=negative）")
    for job in jobs:
        g = plan_groups.get(job.group)
        if g is None:
            raise ConfigError(
                f"底片 {job.source} 指定的校准组 {job.group!r} 不存在；"
                "请在清单中为该组提供 dark/light 校准图"
            )
        if len(g.dark) < 1:
            raise ConfigError(f"校准组 {job.group!r} 缺少暗场图（至少 1 张）")
        if len(g.light) < 1:
            raise ConfigError(f"校准组 {job.group!r} 缺少亮场图（至少 1 张）")
    # 存在性检查（尺寸检查在管线里按 IHDR 做）
    missing: list[str] = []
    for g in plan_groups.values():
        for p in [*g.dark, *g.light]:
            if not p.is_file():
                missing.append(str(p))
    for j in jobs:
        if not j.source.is_file():
            missing.append(str(j.source))
    if missing:
        raise ConfigError("以下输入文件不存在:\n  " + "\n  ".join(missing))
