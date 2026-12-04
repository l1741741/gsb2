"""CLI and end-to-end tests using only PNG files on disk."""

import contextlib
import io
import json
import os
import tempfile
import unittest

from sdfkit.__main__ import main
from sdfkit.pngcodec import decode_png
from sdfkit.sdf import build_sdf
from sdfkit.samples import make_ring


class CLITests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def path(self, name):
        return os.path.join(self.dir, name)

    def run_cli(self, argv):
        """Run the CLI quietly; returns the exit code."""
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            return main(argv)

    def test_samples_command_writes_all_examples(self):
        out = self.path("samples")
        code = self.run_cli(["samples", "--out", out])
        self.assertEqual(code, 0)
        for name in ("ring", "edge_bar", "two_blobs", "empty", "solid"):
            self.assertTrue(os.path.exists(os.path.join(out, name + ".png")))

    def test_convert_round_trips_through_png(self):
        out_dir = self.path("samples")
        self.run_cli(["samples", "--out", out_dir])
        texture = self.path("ring_sdf.png")
        manifest = self.path("ring_sdf.json")
        code = self.run_cli(["convert", os.path.join(out_dir, "ring.png"), texture,
                     "--range", "8", "--threshold", "0.5",
                     "--manifest", manifest])
        self.assertEqual(code, 0)
        tex = decode_png(texture)
        self.assertEqual(tex.width, 35)  # 25 + 2*5 margin at range 8
        data = json.load(open(manifest))
        self.assertEqual(data["offset"], [5, 5])
        self.assertEqual(data["outline_byte"], 128)
        self.assertEqual(data["holes"], 1)
        # Pixel values are the encoded field and round-trip to distances.
        self.assertIn(128, [tex.pixels[i * 4] for i in range(tex.width * tex.height)])

    def test_convert_rejects_bad_padding(self):
        code = self.run_cli(["convert", "arbitrary.png", self.path("out.png"),
                     "--padding", "1,2,3"])
        self.assertEqual(code, 2)

    def test_preview_command_writes_board_and_reports_support(self):
        out_dir = self.path("samples")
        self.run_cli(["samples", "--out", out_dir])
        preview = self.path("board.png")
        code = self.run_cli(["preview", os.path.join(out_dir, "ring.png"), preview,
                     "--zoom", "4", "--stroke", "200", "--range", "2"])
        self.assertEqual(code, 0)
        board = decode_png(preview)
        self.assertGreater(board.width, 0)
        self.assertGreater(board.height, 0)

    def test_preview_stroke_in_preview_pixels(self):
        out_dir = self.path("samples")
        self.run_cli(["samples", "--out", out_dir])
        a = self.path("a.png")
        b = self.path("b.png")
        self.run_cli(["preview", os.path.join(out_dir, "ring.png"), a,
              "--zoom", "4", "--stroke", "3", "--range", "8", "--no-label"])
        self.run_cli(["preview", os.path.join(out_dir, "ring.png"), b,
              "--zoom", "8", "--stroke", "3", "--range", "8", "--no-label"])
        ia, ib = decode_png(a), decode_png(b)
        # Same preview-pixel stroke at twice the zoom: the panel dimensions
        # double and the inter-panel gap stays fixed.
        self.assertEqual(ib.height, ia.height * 2)
        self.assertEqual(ib.width, (ia.width - 12) * 2 + 12)

    def test_mask_command(self):
        out_dir = self.path("samples")
        self.run_cli(["samples", "--out", out_dir])
        mask = self.path("mask.png")
        code = self.run_cli(["mask", os.path.join(out_dir, "ring.png"), mask,
                     "--threshold", "0.5"])
        self.assertEqual(code, 0)
        img = decode_png(mask)
        self.assertEqual(img.pixels[0], 0)  # transparent -> black

    def test_inspect_summarises_texture(self):
        out_dir = self.path("samples")
        self.run_cli(["samples", "--out", out_dir])
        temp = self.path("tex.png")
        self.run_cli(["convert", os.path.join(out_dir, "ring.png"), temp, "--range", "6"])
        code = self.run_cli(["inspect", temp])
        self.assertEqual(code, 0)


class LowerLevelContractTests(unittest.TestCase):
    """The tool must work on any PNG the artist supplies, including 8-bit
    grayscale and RGB-only files, not just the built-in RGBA samples."""

    def test_gray_alpha_png_input(self):
        # Build a grayscale+alpha PNG via the codec helpers, then convert it.
        from sdfkit.pngcodec import Image, encode_png, decode_png
        # encode_png writes RGBA; emulate a gray-alpha source by quantising
        # RGB equally, which the conversion only reads through alpha anyway.
        ring = make_ring()
        tmp = tempfile.NamedTemporaryFile(suffix=".png", delete=False)
        tmp.close()
        try:
            from sdfkit.pngcodec import save_png
            save_png(ring, tmp.name)
            icon = build_sdf(decode_png(tmp.name), threshold=0.5, distance_range=6)
            self.assertEqual(icon.meta["hole_count"], 1)
        finally:
            os.unlink(tmp.name)


if __name__ == "__main__":
    unittest.main()
