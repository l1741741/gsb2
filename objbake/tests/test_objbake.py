#!/usr/bin/env python3
"""objbake 单元测试: python3 -m unittest discover -s tests -v"""

import json
import math
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import objbake  # noqa: E402


def write(directory, name, text):
    path = os.path.join(directory, name)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)
    return path


TRI_OBJ = """\
v 0 0 0
v 1 0 0
v 0 1 0
vt 0 0
vt 1 0
vt 0 1
vn 0 0 1
usemtl skin
f 1/1/1 2/2/1 3/3/1
"""

IDENTITY = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]


def instances_json(directory, entries):
    return write(directory, "instances.json",
                 json.dumps({"instances": entries}))


class ParseTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()

    def test_negative_indices(self):
        path = write(self.dir, "neg.obj",
                     "v 0 0 0\nv 1 0 0\nv 0 1 0\nf -3 -2 -1\n")
        mesh = objbake.parse_obj(path)
        self.assertEqual([c[0] for c in mesh.faces[0].corners], [0, 1, 2])

    def test_index_out_of_range_reports_line(self):
        path = write(self.dir, "bad.obj",
                     "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 9\n")
        with self.assertRaises(objbake.BakeError) as ctx:
            objbake.parse_obj(path)
        msg = str(ctx.exception)
        self.assertIn("bad.obj:4", msg)
        self.assertIn("越界", msg)

    def test_non_triangle_rejected(self):
        path = write(self.dir, "quad.obj",
                     "v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nf 1 2 3 4\n")
        with self.assertRaises(objbake.BakeError) as ctx:
            objbake.parse_obj(path)
        self.assertIn("quad.obj:5", str(ctx.exception))


class BakeTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.src = write(self.dir, "tri.obj", TRI_OBJ)

    def bake_one(self, matrix, name="inst", extra_entries=None):
        entries = [{"name": name, "source": "tri.obj", "matrix": matrix}]
        if extra_entries:
            entries += extra_entries
        table = instances_json(self.dir, entries)
        instances = objbake.load_instances(table)
        return objbake.bake(instances)

    def test_mirror_flips_winding_and_keeps_orientation(self):
        mirror = [[-1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]
        obj_text, report = self.bake_one(mirror)
        inst = report["instances"][0]
        self.assertTrue(inst["mirrored"])
        self.assertLess(inst["determinant"], 0)
        tri = inst["triangle_detail"][0]
        self.assertTrue(tri["winding_flipped"])
        # 镜像后几何法线应为 (0,0,1) — 朝向与原模型一致
        self.assertEqual(tri["geom_normal_baked"], [0.0, 0.0, 1.0])
        self.assertAlmostEqual(tri["orientation_dot"], 1.0)
        # 输出里三角形绕序被翻转: 从输出几何直接验证朝向
        lines = obj_text.splitlines()
        v = [[float(t) for t in l.split()[1:4]]
             for l in lines if l.startswith("v ")]
        f = [l.split()[1:4] for l in lines if l.startswith("f ")][0]
        idx = [int(tok.split("/")[0]) - 1 for tok in f]
        p0, p1, p2 = (v[i] for i in idx)
        e1 = objbake.sub(p1, p0)
        e2 = objbake.sub(p2, p0)
        gn = objbake.normalize(objbake.cross(e1, e2), "test")
        self.assertAlmostEqual(gn[2], 1.0)  # 正面仍朝 +Z

    def test_nonuniform_scale_normal_uses_inverse_transpose(self):
        # 斜面法线 (-0.707,0,0.707), X 方向放大 2 倍后法线必须转向
        src = write(self.dir, "ramp.obj",
                    "v 0 0 0\nv 2 0 2\nv 0 2 0\n"
                    "vn -0.7071068 0 0.7071068\n"
                    "f 1//1 2//1 3//1\n")
        entries = [{"name": "ramp", "source": "ramp.obj",
                    "matrix": [[2, 0, 0, 0], [0, 1, 0, 0],
                               [0, 0, 1, 0], [0, 0, 0, 1]]}]
        table = instances_json(self.dir, entries)
        obj_text, report = objbake.bake(objbake.load_instances(table))
        tri = report["instances"][0]["triangle_detail"][0]
        # 几何法线与期望法线(逆转置变换)一致 -> 法线仍垂直于表面
        self.assertAlmostEqual(tri["orientation_dot"], 1.0)
        vn_lines = [l for l in obj_text.splitlines() if l.startswith("vn ")]
        self.assertEqual(len(vn_lines), 1)
        nx, ny, nz = (float(t) for t in vn_lines[0].split()[1:4])
        # 非均匀缩放后法线不再是原方向(-0.707,0,0.707), 但仍与表面垂直
        self.assertAlmostEqual(nx, -0.447214, places=5)
        self.assertAlmostEqual(ny, 0.0, places=5)
        self.assertAlmostEqual(nz, 0.894427, places=5)

    def test_uv_pairs_follow_vertices(self):
        matrix = [[0, -1, 0, 5], [1, 0, 0, 6], [0, 0, 1, 7],
                  [0, 0, 0, 1]]  # 旋转 90 度 + 平移
        obj_text, _ = self.bake_one(matrix)
        lines = obj_text.splitlines()
        v = [l.split()[1:4] for l in lines if l.startswith("v ")]
        vt = [l.split()[1:3] for l in lines if l.startswith("vt ")]
        f = [l.split()[1:4] for l in lines if l.startswith("f ")][0]
        # 每个面元引用的 v/vt 配对与源文件一致(源里 vi==ti)
        for tok in f:
            vi, ti, _ = tok.split("/")
            self.assertEqual(int(vi), int(ti))
        self.assertEqual(len(v), 3)
        self.assertEqual(len(vt), 3)

    def test_parent_child_composition(self):
        entries = [
            {"name": "root", "source": "tri.obj",
             "matrix": [[1, 0, 0, 10], [0, 1, 0, 0], [0, 0, 1, 0],
                        [0, 0, 0, 1]]},
            {"name": "child", "source": "tri.obj", "parent": "root",
             "matrix": [[2, 0, 0, 1], [0, 2, 0, 0], [0, 0, 2, 0],
                        [0, 0, 0, 1]]},
        ]
        table = instances_json(self.dir, entries)
        _, report = objbake.bake(objbake.load_instances(table))
        child = [r for r in report["instances"] if r["name"] == "child"][0]
        # 子顶点 (0,0,0) -> 本地 (1,0,0) -> 世界 (11,0,0)
        self.assertEqual(child["bbox_baked"][0][0], 11.0)
        self.assertEqual(child["bbox_baked"][1][0], 13.0)

    def test_cycle_detected(self):
        entries = [
            {"name": "a", "source": "tri.obj", "matrix": IDENTITY,
             "parent": "b"},
            {"name": "b", "source": "tri.obj", "matrix": IDENTITY,
             "parent": "a"},
        ]
        table = instances_json(self.dir, entries)
        with self.assertRaises(objbake.BakeError) as ctx:
            objbake.bake(objbake.load_instances(table))
        self.assertIn("实例环", str(ctx.exception))
        self.assertIn("a", str(ctx.exception))

    def test_zero_scale_rejected(self):
        matrix = [[1, 0, 0, 0], [0, 0, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]
        with self.assertRaises(objbake.BakeError) as ctx:
            self.bake_one(matrix, name="flat")
        self.assertIn("'flat'", str(ctx.exception))
        self.assertIn("行列式为 0", str(ctx.exception))

    def test_missing_normals_get_flat_normals(self):
        write(self.dir, "plain.obj",
              "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n")
        entries = [{"name": "p", "source": "plain.obj", "matrix": IDENTITY}]
        table = instances_json(self.dir, entries)
        obj_text, report = objbake.bake(objbake.load_instances(table))
        inst = report["instances"][0]
        self.assertEqual(inst["normals_generated_flat_faces"], 1)
        vn = [l for l in obj_text.splitlines() if l.startswith("vn ")]
        self.assertEqual(vn, ["vn 0 0 1"])
        f = [l for l in obj_text.splitlines() if l.startswith("f ")][0]
        self.assertIn("//", f)  # 无 UV 时输出 v//vn 形式

    def test_material_conflict_renamed_and_reported(self):
        write(self.dir, "other.obj", TRI_OBJ.replace("skin", "skin"))
        entries = [
            {"name": "one", "source": "tri.obj", "matrix": IDENTITY},
            {"name": "two", "source": "other.obj", "matrix": IDENTITY},
        ]
        table = instances_json(self.dir, entries)
        obj_text, report = objbake.bake(objbake.load_instances(table))
        conflicts = report["material_conflicts"]
        self.assertEqual(len(conflicts), 1)
        self.assertEqual(conflicts[0]["name"], "skin")
        self.assertIn("usemtl tri__skin", obj_text)
        self.assertIn("usemtl other__skin", obj_text)

    def test_group_names_traceable(self):
        obj_text, _ = self.bake_one(IDENTITY, name="hero")
        self.assertIn("o hero", obj_text)
        self.assertIn("g hero__tri", obj_text)


class AtomicOutputTests(unittest.TestCase):
    def test_failed_bake_keeps_old_output(self):
        directory = tempfile.mkdtemp()
        write(directory, "tri.obj", TRI_OBJ)
        out = write(directory, "out.obj", "OLD GOOD OUTPUT\n")
        # 零缩放 -> 烘焙失败
        entries = [{"name": "bad", "source": "tri.obj",
                    "matrix": [[0, 0, 0, 0], [0, 0, 0, 0],
                               [0, 0, 0, 0], [0, 0, 0, 1]]}]
        table = instances_json(directory, entries)
        rc = objbake.main([table, "-o", out,
                           "--report", os.path.join(directory, "r.json")])
        self.assertEqual(rc, 1)
        with open(out, encoding="utf-8") as fh:
            self.assertEqual(fh.read(), "OLD GOOD OUTPUT\n")
        leftovers = [f for f in os.listdir(directory) if ".tmp-" in f]
        self.assertEqual(leftovers, [])

    def test_successful_bake_writes_output_and_report(self):
        directory = tempfile.mkdtemp()
        write(directory, "tri.obj", TRI_OBJ)
        entries = [{"name": "ok", "source": "tri.obj", "matrix": IDENTITY}]
        table = instances_json(directory, entries)
        out = os.path.join(directory, "out.obj")
        rep = os.path.join(directory, "report.json")
        rc = objbake.main([table, "-o", out, "--report", rep])
        self.assertEqual(rc, 0)
        with open(rep, encoding="utf-8") as fh:
            report = json.load(fh)
        self.assertEqual(report["totals"]["triangles"], 1)


if __name__ == "__main__":
    unittest.main()
