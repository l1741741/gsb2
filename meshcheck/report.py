"""Report generation: JSON-friendly dicts and a Markdown summary."""

from __future__ import annotations

from collections import Counter
from typing import Iterable, Optional

from .objio import Face, ObjModel
from .repair import MODE_LABELS, RepairPlan, plan_to_dict
from .topology import Issue, MeshTopology

KIND_LABELS = {
    "boundary_edge": "边界边",
    "non_manifold_edge": "非流形边(多于两面共用)",
    "winding_conflict": "相邻面绕序冲突",
    "degenerate_face": "退化面",
}


def _issue_to_dict(issue: Issue) -> dict:
    return {
        "kind": issue.kind,
        "label": KIND_LABELS.get(issue.kind, issue.kind),
        "faces": list(issue.faces),
        "component": issue.component,
        "detail": issue.detail,
        "data": issue.data,
    }


def issue_counts(issues: Iterable[Issue]) -> dict[str, int]:
    counts = Counter(issue.kind for issue in issues)
    return {kind: counts.get(kind, 0) for kind in KIND_LABELS}


def component_report(model: ObjModel, topology: MeshTopology,
                     plan: Optional[RepairPlan] = None) -> list[dict]:
    issues = topology.issues_by_component()
    plan_islands = {}
    if plan is not None:
        for island in plan.islands:
            plan_islands[island.island] = island
    components = []
    for component in topology.components:
        entry = {
            "component": component.number,
            "faces": len(component.faces),
            "face_range": [component.faces[0], component.faces[-1]],
            "islands": [],
            "issues": [
                _issue_to_dict(issue) for issue in issues.get(component.number, [])
            ],
            "issue_counts": issue_counts(issues.get(component.number, [])),
        }
        for island_number in component.islands:
            island = topology.islands[island_number - 1]
            planned = plan_islands.get(island_number)
            entry["islands"].append({
                "island": island.number,
                "faces": len(island.faces),
                "closed": island.closed,
                "boundary_edges": island.boundary_edges,
                "touches_non_manifold": island.touches_non_manifold,
                "mode": planned.mode if planned else None,
                "reference_face": planned.reference_face if planned else None,
                "flipped_faces": list(planned.flips) if planned else [],
                "signed_volume": planned.signed_volume if planned else None,
                "outward": planned.outward if planned else None,
                "note": planned.note if planned else "",
            })
        components.append(entry)
    return components


def pairing_signature(face: Face) -> Counter:
    return Counter((corner.v, corner.vt) for corner in face.corners)


def _geometry_corners(face: Face) -> tuple[tuple[int, int | None], ...]:
    return tuple((corner.v, corner.vt) for corner in face.corners)


def _all_corners(face: Face) -> tuple:
    return tuple(face.corners)


def compare_models(original: ObjModel, repaired: ObjModel,
                   plan: Optional[RepairPlan] = None,
                   ignore_normals: bool = False) -> dict:
    """Verify structural invariants between the original and repaired mesh.

    Expected relationship per face: identical corners, or the exact same
    ``v/vt`` triples in reversed order.  ``vn`` may additionally differ when
    normals were regenerated for that face (``ignore_normals=True``); such
    faces are reported separately and do not count as pairing damage.

    The function reports:
    * ``pairing_preserved`` — every corner kept its (position, uv) pair;
    * ``untouched_preserved`` — faces outside the plan's flip list kept their
      full original corner tuples;
    * ``flipped_faces`` — observed reversals, checked against the plan.
    """
    errors: list[str] = []
    if len(original.faces) != len(repaired.faces):
        errors.append(
            f"面数不一致: 原 {len(original.faces)} / 修后 {len(repaired.faces)}"
        )
    if len(original.positions) != len(repaired.positions):
        errors.append(
            f"顶点数不一致: 原 {len(original.positions)} / 修后 {len(repaired.positions)}"
        )
    if len(original.texcoords) != len(repaired.texcoords):
        errors.append(
            f"纹理坐标数不一致: 原 {len(original.texcoords)} / 修后 {len(repaired.texcoords)}"
        )

    reordered: list[int] = []
    changed_pairs: list[int] = []
    untouched_changed: list[int] = []
    normals_changed: list[int] = []
    expected_flips = set(plan.flipped_faces) if plan else set()
    observed_flips: list[int] = []

    limit = min(len(original.faces), len(repaired.faces))
    for index in range(limit):
        before = original.faces[index]
        after = repaired.faces[index]
        if before.number != after.number:
            errors.append(f"面序号顺序变化: {before.number} -> {after.number}")
        if before.group != after.group or before.material != after.material or before.object != after.object:
            errors.append(f"面 {before.number} 的组/材质记录发生变化")
        if pairing_signature(before) != pairing_signature(after):
            changed_pairs.append(before.number)
        before_geometry = _geometry_corners(before)
        after_geometry = _geometry_corners(after)
        if before_geometry == after_geometry:
            if plan and before.number in plan.flipped_faces:
                errors.append(f"计划翻转但面 {before.number} 的绕序未变化")
            if not ignore_normals and _all_corners(before) != _all_corners(after):
                # Normals changed without permission on a non-flipped face.
                normals_changed.append(before.number)
            if plan and before.number in plan.untouched_faces and _all_corners(before) != _all_corners(after):
                untouched_changed.append(before.number)
            continue
        if after_geometry != tuple(reversed(before_geometry)):
            reordered.append(before.number)
            continue
        exact = _all_corners(after) == tuple(reversed(_all_corners(before)))
        if not exact:
            normals_changed.append(before.number)
        if plan and before.number in plan.untouched_faces:
            untouched_changed.append(before.number)
        observed_flips.append(before.number)

    if changed_pairs:
        errors.append(
            "以下面的角顶点/纹理坐标配对发生变化: "
            + ", ".join(map(str, changed_pairs))
        )
    if reordered:
        errors.append(
            "以下面的角顺序不是简单反转(配对可能被破坏): "
            + ", ".join(map(str, reordered))
        )
    if untouched_changed:
        errors.append(
            "以下未计划改动的面发生了变化: "
            + ", ".join(map(str, untouched_changed))
        )
    if normals_changed and not ignore_normals:
        errors.append(
            "以下面的角法线索引发生变化: "
            + ", ".join(map(str, normals_changed))
        )
    observed = set(observed_flips)
    if plan and observed != expected_flips:
        missing = sorted(expected_flips - observed)
        extra = sorted(observed - expected_flips)
        if missing:
            errors.append("计划翻转但文件中未翻转的面: " + ", ".join(map(str, missing)))
        if extra:
            errors.append("计划外被翻转的面: " + ", ".join(map(str, extra)))

    return {
        "ok": not errors,
        "errors": errors,
        "flipped_faces": sorted(observed_flips),
        "expected_flipped_faces": sorted(expected_flips),
        "pairing_preserved": not changed_pairs,
        "untouched_preserved": not untouched_changed,
        "normals_changed_faces": sorted(normals_changed),
        "face_count": [len(original.faces), len(repaired.faces)],
    }


def build_report(original: ObjModel, repaired: Optional[ObjModel],
                 topology: MeshTopology,
                 repaired_topology: Optional[MeshTopology] = None,
                 plan: Optional[RepairPlan] = None,
                 comparison: Optional[dict] = None,
                 source_name: Optional[str] = None,
                 preview_files: Optional[dict] = None,
                 camera: Optional[dict] = None) -> dict:
    issues = topology.issues()
    report = {
        "input": source_name or original.source_path,
        "summary": topology.summary(),
        "issue_counts": issue_counts(issues),
        "issues": [_issue_to_dict(issue) for issue in issues],
        "components": component_report(original, topology, plan),
        "repair": plan_to_dict(plan) if plan else None,
        "verification": comparison,
        "preview": preview_files,
        "camera": camera,
        "warnings": list(original.warnings),
    }
    if repaired is not None and repaired_topology is not None:
        remaining = repaired_topology.issues()
        report["after_summary"] = repaired_topology.summary()
        report["after_issue_counts"] = issue_counts(remaining)
        report["after_issues"] = [_issue_to_dict(issue) for issue in remaining]
        if comparison is not None:
            report["after_components"] = component_report(repaired, repaired_topology)
    return report


def _faces_text(faces: Iterable[int], limit: int = 24) -> str:
    faces = list(faces)
    if not faces:
        return "—"
    if len(faces) <= limit:
        return ", ".join(map(str, faces))
    head = ", ".join(map(str, faces[:limit]))
    return f"{head} … (共 {len(faces)} 个)"


def render_markdown(report: dict) -> str:
    lines: list[str] = []
    source = report.get("input") or "输入"
    lines.append(f"# 网格检查报告 — {source}")
    lines.append("")

    summary = report["summary"]
    lines.append("## 概览")
    lines.append("")
    lines.append(f"- 顶点 {summary['vertices']}，纹理坐标 {summary['texcoords']}，"
                 f"法线 {summary['normals']}，三角面 {summary['faces']}")
    lines.append(f"- 边 {summary['edges']}，几何连通片 {summary['components']}，"
                 f"可定向片 {summary['islands']}")
    lines.append(f"- 边界边 {summary['boundary_edges']}，非流形边 {summary['non_manifold_edges']}，"
                 f"绕序冲突 {summary['winding_conflicts']}，退化面 {summary['degenerate_faces']}")
    lines.append("")

    if report.get("after_summary"):
        after = report["after_summary"]
        lines.append("### 修复后")
        lines.append("")
        lines.append(f"- 边界边 {after['boundary_edges']}，非流形边 {after['non_manifold_edges']}，"
                     f"绕序冲突 {after['winding_conflicts']}，退化面 {after['degenerate_faces']}")
        lines.append("")

    issues = report.get("issues", [])
    lines.append("## 问题清单（按几何连通片分组）")
    lines.append("")
    if not issues:
        lines.append("未发现拓扑问题。")
        lines.append("")
    for component in report.get("components", []):
        lines.append(f"### 连通片 {component['component']} — "
                     f"面 {component['face_range'][0]}..{component['face_range'][1]}"
                     f"（{component['faces']} 个面）")
        lines.append("")
        islands = component["islands"]
        for island in islands:
            closed = "封闭" if island["closed"] else "开放"
            lines.append(f"- 定向片 {island['island']}：{closed}，{island['faces']} 个面，"
                         f"边界边 {island['boundary_edges']}，"
                         f"{'与非流形边相连' if island['touches_non_manifold'] else '仅流形连接'}")
            if island.get("mode"):
                lines.append(f"  - 处理：{MODE_LABELS.get(island['mode'], island['mode'])}"
                             + (f"（参考面 {island['reference_face']}）" if island['reference_face'] else "")
                             + (f"；翻转面 {_faces_text(island['flipped_faces'])}" if island['flipped_faces'] else ""))
                if island.get("note"):
                    lines.append(f"  - 说明：{island['note']}")
        lines.append("")
        counts = component["issue_counts"]
        lines.append("问题计数：" + "，".join(
            f"{KIND_LABELS[key]} {value}" for key, value in counts.items() if value
        ) if any(counts.values()) else "问题计数：无")
        lines.append("")
        if component["issues"]:
            lines.append("| 类型 | 面号 | 位置 | 说明 |")
            lines.append("| --- | --- | --- | --- |")
            for issue in component["issues"]:
                lines.append(
                    f"| {issue['label']} | {_faces_text(issue['faces'])} | "
                    f"连通片 {issue['component']} | {issue['detail']} |"
                )
            lines.append("")

    repair = report.get("repair")
    if repair:
        lines.append("## 修复计划")
        lines.append("")
        lines.append(f"- 翻转的面：{_faces_text(repair['flipped_faces'])}")
        lines.append(f"- 保持原绕序的面：{_faces_text(repair['untouched_faces'])}")
        unresolved = repair.get("unresolved_faces") or []
        lines.append(f"- 明确未参与修复的面：{_faces_text(unresolved)}")
        scope_limited = repair.get("scope_limited_islands") or []
        if scope_limited:
            lines.append(
                "- 因非流形连接而限制修复范围的定向片编号："
                + ", ".join(map(str, scope_limited))
            )
        for note in repair.get("notes", []):
            lines.append(f"- {note}")
        lines.append("")

    verification = report.get("verification")
    if verification:
        lines.append("## 复查")
        lines.append("")
        lines.append(f"- 结果：{'通过' if verification['ok'] else '失败'}")
        lines.append(f"- 实际翻转面：{_faces_text(verification['flipped_faces'])}")
        lines.append(f"- 顶点/纹理坐标配对保留：{'是' if verification['pairing_preserved'] else '否'}")
        lines.append(f"- 未计划改动的面保持原值：{'是' if verification['untouched_preserved'] else '否'}")
        normals_changed = verification.get("normals_changed_faces") or []
        if normals_changed:
            lines.append(
                "- 角法线索引变化的面（重算法线所致）："
                + ", ".join(map(str, normals_changed))
            )
        for error in verification.get("errors", []):
            lines.append(f"- 错误：{error}")
        lines.append("")

    after = report.get("after_issues")
    if after is not None:
        lines.append("## 修复后仍存在的问题")
        lines.append("")
        if not after:
            lines.append("无。")
        else:
            for issue in after:
                lines.append(
                    f"- {issue['label']}：面 {_faces_text(issue['faces'])}"
                    f"（连通片 {issue['component']}）— {issue['detail']}"
                )
        lines.append("")

    preview = report.get("preview")
    if preview:
        lines.append("## 预览")
        lines.append("")
        for name, path in preview.items():
            lines.append(f"- {name}: `{path}`")
        if report.get("camera"):
            camera = report["camera"]
            lines.append(
                f"- 相机：方位角 {camera['azimuth']}，仰角 {camera['elevation']}，"
                f"{camera['width']}×{camera['height']}（两图完全一致）"
            )
        lines.append("")

    warnings = report.get("warnings") or []
    if warnings:
        lines.append("## 输入提示")
        lines.append("")
        for warning in warnings:
            lines.append(f"- {warning}")
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"
