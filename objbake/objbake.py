#!/usr/bin/env python3
"""objbake — 把 OBJ 实例表烘焙成一份可直接审看的 OBJ。

输入: 一份三角面 OBJ 集合 + 一份 JSON 实例表(源文件 / 4x4 变换矩阵 / 可选父实例)。
输出: 单个 OBJ(实例变换已落入顶点与法线) + 一份 JSON 报告。

关键行为:
  * 实例变换按父子关系组合, 世界矩阵 = 父世界矩阵 * 本地矩阵。
  * 矩阵行列式为负(镜像)时翻转三角形绕序, 可见面朝向与原模型一致。
  * 法线用世界矩阵 3x3 的逆转置变换并归一化, 非均匀缩放下仍垂直于表面。
  * 缺法线的三角面一律按烘焙后几何生成平面法线(行为一致, 报告中计数)。
  * 行列式为 0(零缩放)、实例环、索引越界等错误指名对象与行号,
    且不会留下覆盖旧成品的半份 OBJ(先写临时文件, 成功后原子替换)。

用法:
  python3 objbake.py instances.json -o baked.obj --report report.json
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys


class BakeError(Exception):
    """可预期的烘焙错误; 消息里必须带对象名或 文件:行号。"""


# ---------------------------------------------------------------------------
# 矩阵工具(行主序 4x4, 列向量约定: p' = M * p)
# ---------------------------------------------------------------------------

def mat4_identity():
    return [[1.0 if i == j else 0.0 for j in range(4)] for i in range(4)]


def mat4_mul(a, b):
    return [[sum(a[i][k] * b[k][j] for k in range(4)) for j in range(4)]
            for i in range(4)]


def mat3_of(m):
    return [row[:3] for row in m[:3]]


def det3(m):
    return (m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
            - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
            + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]))


def inv3(m):
    """3x3 逆矩阵; 奇异时返回 None。"""
    d = det3(m)
    if d == 0.0:
        return None
    c = [[0.0] * 3 for _ in range(3)]
    for i in range(3):
        for j in range(3):
            rows = [r for r in range(3) if r != i]
            cols = [c_ for c_ in range(3) if c_ != j]
            minor = (m[rows[0]][cols[0]] * m[rows[1]][cols[1]]
                     - m[rows[0]][cols[1]] * m[rows[1]][cols[0]])
            c[j][i] = ((-1.0) ** (i + j)) * minor / d  # 伴随矩阵 = 余子式转置
    return c


def transpose3(m):
    return [[m[j][i] for j in range(3)] for i in range(3)]


def xform_point(m, p):
    x, y, z = p
    return tuple(m[i][0] * x + m[i][1] * y + m[i][2] * z + m[i][3]
                 for i in range(3))


def xform_dir(m3, v):
    x, y, z = v
    return tuple(m3[i][0] * x + m3[i][1] * y + m3[i][2] * z
                 for i in range(3))


def normalize(v, what):
    n = math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])
    if n == 0.0:
        raise BakeError(f"{what}: 零长度向量, 无法归一化")
    return (v[0] / n, v[1] / n, v[2] / n)


def sub(a, b):
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def cross(a, b):
    return (a[1] * b[2] - a[2] * b[1],
            a[2] * b[0] - a[0] * b[2],
            a[0] * b[1] - a[1] * b[0])


def dot(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def bbox_of(points):
    lo = [min(p[i] for p in points) for i in range(3)]
    hi = [max(p[i] for p in points) for i in range(3)]
    return [lo, hi]


# ---------------------------------------------------------------------------
# OBJ 解析(仅三角面; v/vt/vn 索引各自可缺省; 支持负索引)
# ---------------------------------------------------------------------------

class Face:
    __slots__ = ("corners", "material", "group", "line")

    def __init__(self, corners, material, group, line):
        self.corners = corners          # [(vi, ti, ni)], ti/ni 可为 None
        self.material = material        # 当前 usemtl, 可为 None
        self.group = group              # 当前 o/g 名, 可为 None
        self.line = line                # 源文件行号(1 起)


class SourceMesh:
    def __init__(self, path):
        self.path = path
        self.verts = []
        self.uvs = []
        self.norms = []
        self.faces = []
        self.mtllibs = []


def _resolve_index(raw, count, kind, path, line_no):
    try:
        idx = int(raw)
    except ValueError:
        raise BakeError(f"{path}:{line_no}: {kind}索引 {raw!r} 不是整数")
    if idx == 0:
        raise BakeError(f"{path}:{line_no}: {kind}索引 0 非法(OBJ 索引从 1 起)")
    r = idx - 1 if idx > 0 else count + idx   # 负索引: -1 = 最后一个
    if r < 0 or r >= count:
        raise BakeError(
            f"{path}:{line_no}: {kind}索引 {idx} 越界(当前共 {count} 个)")
    return r


def parse_obj(path):
    mesh = SourceMesh(path)
    cur_mtl = None
    cur_group = None
    try:
        fh = open(path, "r", encoding="utf-8", errors="replace")
    except OSError as e:
        raise BakeError(f"无法读取源文件 {path}: {e}")
    with fh:
        for line_no, raw in enumerate(fh, 1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            parts = line.split()
            kw = parts[0]
            if kw == "v" or kw == "vn" or kw == "vt":
                try:
                    vals = [float(t) for t in parts[1:]]
                except ValueError:
                    raise BakeError(f"{path}:{line_no}: {kw} 行含非数值分量")
                if kw == "v":
                    if len(vals) < 3:
                        raise BakeError(f"{path}:{line_no}: v 需要 3 个分量")
                    mesh.verts.append(tuple(vals[:3]))
                elif kw == "vn":
                    if len(vals) != 3:
                        raise BakeError(f"{path}:{line_no}: vn 需要 3 个分量")
                    mesh.norms.append(tuple(vals))
                else:
                    if len(vals) < 2:
                        raise BakeError(f"{path}:{line_no}: vt 需要至少 2 个分量")
                    mesh.uvs.append(tuple(vals[:2]))
            elif kw == "f":
                corners = []
                seen_vt = set()
                seen_vn = set()
                for tok in parts[1:]:
                    fields = tok.split("/")
                    if len(fields) > 3:
                        raise BakeError(f"{path}:{line_no}: 面元 {tok!r} 格式非法")
                    vi = _resolve_index(fields[0], len(mesh.verts),
                                        "顶点", path, line_no)
                    ti = None
                    ni = None
                    if len(fields) >= 2 and fields[1] != "":
                        ti = _resolve_index(fields[1], len(mesh.uvs),
                                            "纹理坐标", path, line_no)
                    if len(fields) == 3 and fields[2] != "":
                        ni = _resolve_index(fields[2], len(mesh.norms),
                                            "法线", path, line_no)
                    seen_vt.add(ti is not None)
                    seen_vn.add(ni is not None)
                    corners.append((vi, ti, ni))
                if len(corners) != 3:
                    raise BakeError(
                        f"{path}:{line_no}: 输入须为三角面, 此面有 "
                        f"{len(corners)} 个顶点")
                if len(seen_vt) > 1 or len(seen_vn) > 1:
                    raise BakeError(
                        f"{path}:{line_no}: 同一面内顶点格式不一致"
                        "(vt/vn 须全有或全无)")
                mesh.faces.append(Face(corners, cur_mtl, cur_group, line_no))
            elif kw == "usemtl":
                cur_mtl = " ".join(parts[1:])
            elif kw in ("o", "g"):
                cur_group = " ".join(parts[1:]) or None
            elif kw == "mtllib":
                mesh.mtllibs.append(" ".join(parts[1:]))
            elif kw in ("s", "vp", "l", "p", "curv", "surf"):
                continue  # 与三角面烘焙无关, 忽略
            else:
                continue  # 未知关键字容错跳过
    return mesh


# ---------------------------------------------------------------------------
# 实例表
# ---------------------------------------------------------------------------

def _parse_matrix(value, name):
    if (isinstance(value, list) and len(value) == 4
            and all(isinstance(r, list) and len(r) == 4 for r in value)):
        flat = [x for r in value for x in r]
    elif isinstance(value, list) and len(value) == 16:
        flat = value
    else:
        raise BakeError(
            f"实例 {name!r}: matrix 须为 4x4 嵌套数组或 16 个数的行主序数组")
    try:
        nums = [float(x) for x in flat]
    except (TypeError, ValueError):
        raise BakeError(f"实例 {name!r}: matrix 含非数值元素")
    return [nums[i * 4:(i + 1) * 4] for i in range(4)]


def load_instances(json_path):
    try:
        with open(json_path, "r", encoding="utf-8") as fh:
            doc = json.load(fh)
    except OSError as e:
        raise BakeError(f"无法读取实例表 {json_path}: {e}")
    except json.JSONDecodeError as e:
        raise BakeError(f"实例表 {json_path} 第 {e.lineno} 行: JSON 解析失败: {e.msg}")
    entries = doc.get("instances") if isinstance(doc, dict) else doc
    if not isinstance(entries, list):
        raise BakeError(f"实例表 {json_path}: 顶层须为数组或含 \"instances\" 数组")
    base = os.path.dirname(os.path.abspath(json_path))
    instances = []
    seen = set()
    for i, ent in enumerate(entries):
        where = f"实例表第 {i + 1} 项"
        if not isinstance(ent, dict):
            raise BakeError(f"{where}: 须为对象")
        name = ent.get("name")
        if not name or not isinstance(name, str):
            raise BakeError(f"{where}: 缺少字符串字段 \"name\"")
        if name in seen:
            raise BakeError(f"{where}: 实例名 {name!r} 重复")
        seen.add(name)
        source = ent.get("source")
        if not source or not isinstance(source, str):
            raise BakeError(f"实例 {name!r}: 缺少字符串字段 \"source\"")
        if "matrix" not in ent:
            raise BakeError(f"实例 {name!r}: 缺少 \"matrix\"")
        matrix = _parse_matrix(ent["matrix"], name)
        parent = ent.get("parent")
        if parent is not None and not isinstance(parent, str):
            raise BakeError(f"实例 {name!r}: \"parent\" 须为字符串或 null")
        instances.append({
            "name": name,
            "source": source if os.path.isabs(source)
                      else os.path.normpath(os.path.join(base, source)),
            "matrix": matrix,
            "parent": parent,
        })
    return instances


def compose_world_transforms(instances):
    """按父子关系组合世界矩阵; 检出环与悬空父引用。"""
    by_name = {inst["name"]: inst for inst in instances}
    for inst in instances:
        if inst["parent"] is not None and inst["parent"] not in by_name:
            raise BakeError(
                f"实例 {inst['name']!r}: 父实例 {inst['parent']!r} 不存在")
    world = {}
    visiting = []

    def visit(name):
        if name in world:
            return world[name]
        if name in visiting:
            cycle = " -> ".join(visiting[visiting.index(name):] + [name])
            raise BakeError(f"实例环: {cycle}")
        visiting.append(name)
        inst = by_name[name]
        if inst["parent"] is None:
            w = inst["matrix"]
        else:
            w = mat4_mul(visit(inst["parent"]), inst["matrix"])
        visiting.pop()
        world[name] = w
        return w

    for inst in instances:
        visit(inst["name"])
    return world


# ---------------------------------------------------------------------------
# 烘焙
# ---------------------------------------------------------------------------

def _fmt(x):
    s = f"{x:.6f}".rstrip("0").rstrip(".")
    return s if s not in ("-0", "") else "0"


def _sanitize(name):
    return "_".join(str(name).split()) or "default"


def bake(instances, tri_detail_limit=1000):
    """返回 (obj_text, report)。任何 BakeError 都在写出文件之前抛出。"""
    world = compose_world_transforms(instances)

    meshes = {}
    for inst in instances:
        src = inst["source"]
        if src not in meshes:
            meshes[src] = parse_obj(src)

    # 材质冲突: 同名材质被不同源文件引用 -> 统一改名为 <源文件主干>__<材质名>
    mtl_owners = {}
    for inst in instances:
        mesh = meshes[inst["source"]]
        for face in mesh.faces:
            if face.material:
                mtl_owners.setdefault(face.material, set()).add(inst["source"])
    conflicts = {}
    for mtl, owners in sorted(mtl_owners.items()):
        if len(owners) > 1:
            conflicts[mtl] = {
                "sources": sorted(os.path.basename(s) for s in owners),
                "renamed": {os.path.basename(s):
                            f"{os.path.splitext(os.path.basename(s))[0]}__{mtl}"
                            for s in owners},
            }

    out_lines = [
        "# objbake 输出 — 实例变换已烘焙进顶点与法线",
        f"# 实例数: {len(instances)}",
    ]
    report_instances = []
    v_off = vt_off = vn_off = 0

    for inst in instances:
        name = inst["name"]
        mesh = meshes[inst["source"]]
        w = world[name]
        m3 = mat3_of(w)
        det = det3(m3)
        if det == 0.0:
            raise BakeError(
                f"实例 {name!r}: 世界矩阵 3x3 行列式为 0(零缩放), "
                "法线不可求, 请修正变换")
        nmat = transpose3(inv3(m3))  # 法线矩阵 = 逆矩阵的转置
        mirrored = det < 0.0

        v_map, vt_map, vn_map = {}, {}, {}
        inst_v, inst_vt, inst_vn = [], [], []
        face_records = []
        n_provided = n_generated = 0
        materials_used = []
        groups_used = []
        baked_positions = []

        def emit_vertex(src_vi):
            if src_vi not in v_map:
                p = xform_point(w, mesh.verts[src_vi])
                v_map[src_vi] = len(inst_v)
                inst_v.append(p)
                baked_positions.append(p)
            return v_map[src_vi]

        def emit_uv(src_ti):
            if src_ti not in vt_map:
                vt_map[src_ti] = len(inst_vt)
                inst_vt.append(mesh.uvs[src_ti])
            return vt_map[src_ti]

        def emit_normal(vec):
            key = tuple(round(c, 9) for c in vec)
            if key not in vn_map:
                vn_map[key] = len(inst_vn)
                inst_vn.append(vec)
            return vn_map[key]

        for tri_idx, face in enumerate(mesh.faces):
            corners = list(face.corners)
            if mirrored:
                corners.reverse()  # 镜像: 翻转绕序, 保持正面朝向一致
            out_corners = []
            src_pts = [mesh.verts[c[0]] for c in face.corners]
            out_pts = [xform_point(w, mesh.verts[c[0]]) for c in corners]
            has_vn = face.corners[0][2] is not None
            flat_n = None
            if not has_vn:
                flat_n = normalize(
                    cross(sub(out_pts[1], out_pts[0]),
                          sub(out_pts[2], out_pts[0])),
                    f"{mesh.path}:{face.line}: 零面积三角面, 平面法线不可求")
                n_generated += 1
            else:
                n_provided += 1
            for (vi, ti, ni), _p in zip(corners, out_pts):
                o_v = emit_vertex(vi)
                o_vt = emit_uv(ti) if ti is not None else None
                if has_vn:
                    n = normalize(
                        xform_dir(nmat, mesh.norms[ni]),
                        f"{mesh.path}:{face.line}: 源法线")
                    o_vn = emit_normal(n)
                else:
                    o_vn = emit_normal(flat_n)
                out_corners.append((o_v, o_vt, o_vn))
            mtl = face.material
            if mtl and mtl in conflicts:
                mtl = conflicts[mtl]["renamed"][os.path.basename(inst["source"])]
            if mtl and mtl not in materials_used:
                materials_used.append(mtl)
            grp = face.group or os.path.splitext(
                os.path.basename(inst["source"]))[0]
            grp = f"{_sanitize(name)}__{_sanitize(grp)}"
            if grp not in groups_used:
                groups_used.append(grp)
            face_records.append((out_corners, mtl, grp))

            if tri_idx < tri_detail_limit:
                entry = {
                    "triangle": tri_idx,
                    "source_line": face.line,
                    "winding_flipped": mirrored,
                    "normal_source": "provided" if has_vn else "generated_flat",
                }
                src_cross = cross(sub(src_pts[1], src_pts[0]),
                                  sub(src_pts[2], src_pts[0]))
                out_cross = cross(sub(out_pts[1], out_pts[0]),
                                  sub(out_pts[2], out_pts[0]))
                if (dot(src_cross, src_cross) > 0.0
                        and dot(out_cross, out_cross) > 0.0):
                    src_gn = normalize(src_cross, "几何法线")
                    out_gn = normalize(out_cross, "几何法线")
                    expect = normalize(xform_dir(nmat, src_gn), "期望法线")
                    entry.update({
                        "geom_normal_source": [round(c, 6) for c in src_gn],
                        "geom_normal_baked": [round(c, 6) for c in out_gn],
                        "geom_normal_expected": [round(c, 6) for c in expect],
                        "orientation_dot": round(dot(out_gn, expect), 6),
                    })
                else:
                    entry["degenerate"] = True  # 零面积三角面, 朝向不可对照
                face_records[-1] += (entry,)

        # ---- 写实例块 ----
        out_lines.append(f"o {_sanitize(name)}")
        out_lines.append(f"# source: {inst['source']}")
        if inst["parent"]:
            out_lines.append(f"# parent: {inst['parent']}")
        out_lines.append(f"# determinant: {det:.6g}"
                         + (" (镜像, 已翻转绕序)" if mirrored else ""))
        for p in inst_v:
            out_lines.append(f"v {_fmt(p[0])} {_fmt(p[1])} {_fmt(p[2])}")
        for t in inst_vt:
            out_lines.append(f"vt {_fmt(t[0])} {_fmt(t[1])}")
        for n in inst_vn:
            out_lines.append(f"vn {_fmt(n[0])} {_fmt(n[1])} {_fmt(n[2])}")
        cur_g = cur_mtl = None
        for rec in face_records:
            corners, mtl, grp = rec[0], rec[1], rec[2]
            if grp != cur_g:
                out_lines.append(f"g {grp}")
                cur_g = grp
            if mtl != cur_mtl:
                if mtl:
                    out_lines.append(f"usemtl {mtl}")
                cur_mtl = mtl
            toks = []
            for (ov, ovt, ovn) in corners:
                gv = v_off + ov + 1
                gt = vt_off + ovt + 1 if ovt is not None else None
                gn = vn_off + ovn + 1
                if gt is None:
                    toks.append(f"{gv}//{gn}")
                else:
                    toks.append(f"{gv}/{gt}/{gn}")
            out_lines.append("f " + " ".join(toks))
        v_off += len(inst_v)
        vt_off += len(inst_vt)
        vn_off += len(inst_vn)

        src_bbox = bbox_of(mesh.verts) if mesh.verts else None
        baked_bbox = bbox_of(baked_positions) if baked_positions else None
        detail = [rec[3] for rec in face_records if len(rec) > 3]
        report_instances.append({
            "name": name,
            "source": os.path.basename(inst["source"]),
            "parent": inst["parent"],
            "determinant": round(det, 6),
            "mirrored": mirrored,
            "triangles": len(face_records),
            "vertices_out": len(inst_v),
            "uvs_out": len(inst_vt),
            "normals_out": len(inst_vn),
            "normals_provided_faces": n_provided,
            "normals_generated_flat_faces": n_generated,
            "materials": materials_used,
            "groups": groups_used,
            "bbox_source": src_bbox,
            "bbox_baked": baked_bbox,
            "triangle_detail": detail,
            "triangle_detail_truncated":
                max(0, len(face_records) - len(detail)),
        })

    report = {
        "instances": report_instances,
        "material_conflicts": [
            {"name": mtl, **info} for mtl, info in conflicts.items()
        ],
        "sources": {
            os.path.basename(src): {"mtllib": m.mtllibs}
            for src, m in meshes.items()
        },
        "totals": {
            "instances": len(instances),
            "triangles": sum(r["triangles"] for r in report_instances),
            "vertices": v_off,
            "uvs": vt_off,
            "normals": vn_off,
        },
    }
    return "\n".join(out_lines) + "\n", report


# ---------------------------------------------------------------------------
# 写出(临时文件 + 原子替换, 失败不留半份成品)
# ---------------------------------------------------------------------------

def write_atomic(path, text):
    directory = os.path.dirname(os.path.abspath(path))
    tmp = os.path.join(directory,
                       f".{os.path.basename(path)}.tmp-{os.getpid()}")
    try:
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(text)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="把 OBJ 实例表烘焙成一份可直接审看的 OBJ")
    ap.add_argument("instances", help="JSON 实例表路径")
    ap.add_argument("-o", "--output", required=True, help="输出 OBJ 路径")
    ap.add_argument("--report", help="报告 JSON 路径(默认 <output>.report.json)")
    ap.add_argument("--tri-detail", type=int, default=1000,
                    help="报告中每个实例保留的逐三角形对照条数(默认 1000)")
    args = ap.parse_args(argv)

    try:
        instances = load_instances(args.instances)
        obj_text, report = bake(instances, tri_detail_limit=args.tri_detail)
        report_path = args.report or (args.output + ".report.json")
        report["output"] = os.path.abspath(args.output)
        write_atomic(args.output, obj_text)
        write_atomic(report_path, json.dumps(report, ensure_ascii=False,
                                             indent=2) + "\n")
    except BakeError as e:
        print(f"objbake: 错误: {e}", file=sys.stderr)
        return 1
    except OSError as e:
        print(f"objbake: 错误: 写文件失败: {e}", file=sys.stderr)
        return 1

    t = report["totals"]
    print(f"objbake: {t['instances']} 个实例, {t['triangles']} 个三角形, "
          f"{t['vertices']} 顶点 / {t['uvs']} UV / {t['normals']} 法线")
    for c in report["material_conflicts"]:
        print(f"objbake: 材质冲突: {c['name']!r} 被 "
              f"{', '.join(c['sources'])} 引用, 已按源文件改名")
    print(f"objbake: 输出 {args.output}")
    print(f"objbake: 报告 {report_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
