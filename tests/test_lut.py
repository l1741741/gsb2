import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lutproof.lut import (  # noqa: E402
    LUTError,
    affine_lut,
    identity_lut,
    load_lut,
    lut_to_cube_text,
    parse_cube_text,
    write_cube,
)
from lutproof.interp import sample_pixel  # noqa: E402


CUBE = """# sample cube
TITLE "unit"
LUT_3D_SIZE 2
DOMAIN_MIN 0 0 0
DOMAIN_MAX 1 1 1
0.0 0.0 0.0
1.0 0.0 0.0
0.0 1.0 0.0
1.0 1.0 0.0
0.0 0.0 1.0
1.0 0.0 1.0
0.0 1.0 1.0
1.0 1.0 1.0
"""


class TestCube(unittest.TestCase):
    def test_parse_order_and_nodes(self):
        lut = parse_cube_text(CUBE)
        self.assertEqual(lut.size, 2)
        self.assertEqual(lut.title, "unit")
        # R 最快：第 2 行是 (ir=1,ig=0,ib=0)，输出 R=1
        self.assertEqual(lut.node_output(1, 0, 0), (1.0, 0.0, 0.0))
        # 最后一行 (1,1,1)
        self.assertEqual(lut.node_output(1, 1, 1), (1.0, 1.0, 1.0))

    def test_domain_input_range(self):
        text = CUBE.replace("DOMAIN_MIN 0 0 0", "DOMAIN_MIN 0.2 0.2 0.2").replace(
            "DOMAIN_MAX 1 1 1", "DOMAIN_MAX 0.8 0.8 0.8")
        lut = parse_cube_text(text)
        self.assertEqual(lut.domain_min, (0.2, 0.2, 0.2))
        # x=0.2 映射到格坐标 0；x=0.8 映射到 N-1
        tr = sample_pixel(0.2, 0.2, 0.2, lut)
        self.assertEqual((tr.coords[0].lower, tr.coords[0].frac), (0, 0.0))
        tr2 = sample_pixel(0.8, 0.8, 0.8, lut)
        self.assertEqual((tr2.coords[0].lower, tr2.coords[0].frac), (0, 1.0))

    def test_roundtrip_file(self):
        lut = identity_lut(5, title="rt")
        with tempfile.TemporaryDirectory() as td:
            p = write_cube(lut, os.path.join(td, "rt.cube"))
            again = load_lut(p)
            self.assertEqual(again.size, 5)
            self.assertEqual(again.title, "rt")
            self.assertEqual(again.r, lut.r)

    def test_bad_data_count(self):
        with self.assertRaises(LUTError):
            parse_cube_text("LUT_3D_SIZE 3\n0 0 0\n1 1 1\n")

    def test_1d_rejected(self):
        with self.assertRaises(LUTError):
            parse_cube_text("LUT_1D_SIZE 2\n0 0 0\n1 1 1\n")

    def test_affine_is_exact_under_trilinear(self):
        lut = affine_lut(4, fr=(0.5, 0.1), fg=(1.0, 0.0), fb=(0.25, 0.0))
        for x in (0.0, 0.13, 0.5, 0.97, 1.0):
            tr = sample_pixel(x, x, x, lut)
            self.assertAlmostEqual(tr.value_out[0], 0.5 * x + 0.1, places=12)
            self.assertAlmostEqual(tr.value_out[1], x, places=12)
            self.assertAlmostEqual(tr.value_out[2], 0.25 * x, places=12)

    def test_cube_text_has_standard_header(self):
        text = lut_to_cube_text(identity_lut(2))
        self.assertIn("LUT_3D_SIZE 2", text)
        self.assertIn("DOMAIN_MIN 0", text)
        # 1 行注释 + TITLE + SIZE + DOMAIN_MIN + DOMAIN_MAX = 5 个头，加 2^3=8 行数据
        self.assertEqual(len(text.splitlines()), 5 + 8)


if __name__ == "__main__":
    unittest.main()
