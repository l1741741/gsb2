#!/usr/bin/env python3
"""生成 objbake 的演示小样: 源 OBJ + 实例表, 写到本脚本旁的 sample/。

覆盖场景:
  * wedge.obj  — 三角棱柱, 含一个斜面, 带 UV 与法线
  * panel.obj  — 双三角面板, 带 UV 与法线; 一个普通实例 + 一个镜像实例
  * crate.obj  — 无法线无 UV 的盒子, 演示一致的平面法线补全
  * roof_cap   — 带父节点的非均匀缩放实例
  * 材质名 "paint" 被 wedge/panel 两个源同时引用, 演示冲突报告与改名
"""

import json
import math
import os

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "sample")


WEDGE_OBJ = """\
# 三角棱柱: 截面为直角三角形, 斜面朝 +X+Y
mtllib sample.mtl
o wedge
v 0 0 0
v 2 0 0
v 0 1.5 0
v 0 0 1
v 2 0 1
v 0 1.5 1
vt 0 0
vt 2 0
vt 0 1.5
vt 0 1
vt 2 1
vt 1.5 1
vn 0 -1 0
vn 0.6 0.8 0
vn -1 0 0
vn 0 0 -1
vn 0 0 1
usemtl paint
g wedge_bottom
f 1/1/1 2/2/1 5/5/1
f 1/1/1 5/5/1 4/4/1
g wedge_slope
f 2/1/2 3/3/2 6/6/2
f 2/1/2 6/6/2 5/5/2
g wedge_back
f 1/1/3 6/3/3 3/2/3
f 1/1/3 4/4/3 6/3/3
g wedge_ends
f 1/1/4 3/2/4 2/3/4
f 4/1/5 5/2/5 6/3/5
"""

PANEL_OBJ = """\
# 1x2 面板, 法线 +Z, 全 UV
mtllib sample.mtl
o panel
v 0 0 0
v 1 0 0
v 1 2 0
v 0 2 0
vt 0 0
vt 1 0
vt 1 1
vt 0 1
vn 0 0 1
usemtl paint
g panel_front
f 1/1/1 2/2/1 3/3/1
f 1/1/1 3/3/1 4/4/1
"""

CRATE_OBJ = """\
# 单位盒, 无法线无 UV — 烘焙时补平面法线
mtllib sample.mtl
o crate
v 0 0 0
v 1 0 0
v 1 1 0
v 0 1 0
v 0 0 1
v 1 0 1
v 1 1 1
v 0 1 1
usemtl crate_mat
g crate_body
f 1 3 2
f 1 4 3
f 5 6 7
f 5 7 8
f 1 2 6
f 1 6 5
f 2 3 7
f 2 7 6
f 3 4 8
f 3 8 7
f 4 1 5
f 4 5 8
"""

SAMPLE_MTL = """\
newmtl paint
Kd 0.8 0.2 0.2
newmtl crate_mat
Kd 0.4 0.6 0.3
"""


def rot_y(deg):
    r = math.radians(deg)
    c, s = math.cos(r), math.sin(r)
    return [[c, 0, s, 0], [0, 1, 0, 0], [-s, 0, c, 0], [0, 0, 0, 1]]


def rot_z(deg):
    r = math.radians(deg)
    c, s = math.cos(r), math.sin(r)
    return [[c, -s, 0, 0], [s, c, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]


def translate(x, y, z):
    return [[1, 0, 0, x], [0, 1, 0, y], [0, 0, 1, z], [0, 0, 0, 1]]


def scale(sx, sy, sz):
    return [[sx, 0, 0, 0], [0, sy, 0, 0], [0, 0, sz, 0], [0, 0, 0, 1]]


def matmul(a, b):
    return [[sum(a[i][k] * b[k][j] for k in range(4)) for j in range(4)]
            for i in range(4)]


def main():
    os.makedirs(OUT, exist_ok=True)
    files = {
        "wedge.obj": WEDGE_OBJ,
        "panel.obj": PANEL_OBJ,
        "crate.obj": CRATE_OBJ,
        "sample.mtl": SAMPLE_MTL,
    }
    instances = {
        "instances": [
            {   # 普通实例: 左件
                "name": "panel_left",
                "source": "panel.obj",
                "matrix": translate(-1.6, 0, 0),
            },
            {   # 镜像实例: 右件, X 取反 — 行列式为负
                "name": "panel_right",
                "source": "panel.obj",
                "matrix": matmul(translate(1.6, 0, 0), scale(-1, 1, 1)),
            },
            {   # 父节点: 旋转 + 平移
                "name": "roof_base",
                "source": "wedge.obj",
                "matrix": matmul(translate(0, 2.2, 0), rot_y(30)),
            },
            {   # 子节点: 非均匀缩放, 继承父节点变换
                "name": "roof_cap",
                "source": "wedge.obj",
                "parent": "roof_base",
                "matrix": matmul(translate(0.4, 1.6, 0),
                                 matmul(rot_z(10), scale(1.4, 0.45, 1.0))),
            },
            {   # 无法线源: 演示一致的平面法线补全
                "name": "crate_1",
                "source": "crate.obj",
                "matrix": matmul(translate(3.5, 0, -1), rot_y(15)),
            },
        ]
    }
    files["instances.json"] = json.dumps(instances, ensure_ascii=False,
                                         indent=2) + "\n"
    for name, text in files.items():
        path = os.path.join(OUT, name)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(text)
        print(f"写出 {path}")
    print("下一步: python3 objbake.py sample/instances.json "
          "-o sample/baked.obj --report sample/report.json")


if __name__ == "__main__":
    main()
