import contextlib
import io
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lutproof import cli  # noqa: E402
from lutproof.lut import identity_lut, channel_swap_lut, write_cube  # noqa: E402
from lutproof.pngcodec import COLOR_TYPE_RGBA, read_png, write_png  # noqa: E402


class TestCliPipeline(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.dir = self.td.name
        self.inp = os.path.join(self.dir, "in.png")
        # 3x1 16 位 RGBA
        pix = [
            0, 0, 0, 0,
            65535, 65535, 65535, 65535,
            12345, 20000, 30000, 40000,
        ]
        write_png(self.inp, 3, 1, 16, COLOR_TYPE_RGBA, pix)
        self.idc = os.path.join(self.dir, "identity.cube")
        write_cube(identity_lut(33, title="id"), self.idc)
        self.swc = os.path.join(self.dir, "swap.cube")
        write_cube(channel_swap_lut(2), self.swc)
        self.pix = pix

    def tearDown(self):
        self.td.cleanup()

    def test_apply_identity_16bit_exact(self):
        out = os.path.join(self.dir, "out.png")
        rc = cli.main(["apply", self.inp, "--lut", self.idc, "--depth", "16",
                       "-o", out, "--probe", "2,0",
                       "--report", os.path.join(self.dir, "r.json")])
        self.assertEqual(rc, 0)
        img = read_png(out)
        self.assertEqual(img.pixels, self.pix)
        rep = json.load(open(os.path.join(self.dir, "r.json"), encoding="utf-8"))
        self.assertIn("sRGB", rep["color_space_convention"])
        self.assertEqual(len(rep["probes"]), 1)
        self.assertEqual(rep["probes"][0]["output_rgb_codes"], [12345, 20000, 30000])

    def test_compare_chain_sheet(self):
        sheet = os.path.join(self.dir, "sheet.png")
        graded = os.path.join(self.dir, "graded.png")
        rc = cli.main(["compare", self.inp,
                       "--lut", self.idc, "--lut", self.swc,
                       "--sheet", sheet, "-o", graded,
                       "--at", "1,0", "--bg", "checker"])
        self.assertEqual(rc, 0)
        sh = read_png(sheet)
        self.assertEqual(sh.bit_depth, 8)
        self.assertEqual(sh.color_type, 2)
        self.assertGreater(sh.width, 3)
        self.assertTrue(os.path.exists(graded))

    def test_probe_json(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = cli.main(["probe", self.inp, "--lut", self.idc, "--at", "2,0", "--json"])
        self.assertEqual(rc, 0)
        data = json.loads(buf.getvalue())
        p = data["probes"][0]
        self.assertEqual(p["input_codes"], [12345, 20000, 30000, 40000])
        self.assertEqual(len(p["stages"][0]["coordinates"]), 3)
        self.assertEqual(p["output_rgb_codes"], [12345, 20000, 30000])

    def test_assets_command(self):
        adir = os.path.join(self.dir, "assets")
        rc = cli.main(["assets", adir])
        self.assertEqual(rc, 0)
        self.assertTrue(os.path.exists(os.path.join(adir, "luts", "identity.cube")))
        self.assertTrue(os.path.exists(os.path.join(adir, "cards", "boundary-card-8.png")))

    def test_missing_file_returns_error(self):
        rc = cli.main(["info", os.path.join(self.dir, "nope.cube")])
        self.assertEqual(rc, 1)


if __name__ == "__main__":
    unittest.main()
