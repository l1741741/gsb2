"""Preview server tests (std lib only, bound to localhost)."""

import json
import threading
import unittest
import urllib.error
import urllib.request

from sdfkit.pngcodec import decode_png
from sdfkit.samples import make_ring
from sdfkit.sdf import build_sdf
from sdfkit.server import make_server


class ServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.icon = build_sdf(make_ring(), threshold=0.5, distance_range=8)
        cls.server = make_server(cls.icon, port=0)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=2)

    def url(self, path):
        return "http://127.0.0.1:%d%s" % (self.port, path)

    def test_index_page_served(self):
        with urllib.request.urlopen(self.url("/")) as r:
            body = r.read()
            self.assertIn(b"<html", body)
            self.assertIn("zoom".encode(), body)

    def test_render_returns_png_matching_cli_geometry(self):
        with urllib.request.urlopen(
                self.url("/render?zoom=6&stroke=4&mode=both")) as r:
            self.assertEqual(r.headers["Content-Type"], "image/png")
            image = decode_png(r.read())
        self.assertEqual(image.width, self.icon.width * 6 * 2 + 12)

    def test_info_reports_holes_and_support(self):
        with urllib.request.urlopen(self.url("/info?zoom=6&stroke=4")) as r:
            info = json.load(r)
        self.assertEqual(info["holes"], 1)
        self.assertEqual(info["pieces"], 1)
        self.assertEqual(info["offset"], [5, 5])
        self.assertTrue(info["support"]["ok"])

    def test_bad_parameter_is_a_client_error(self):
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(self.url("/render?zoom=notanumber"))
        self.assertEqual(ctx.exception.code, 400)

    def test_unknown_path_is_404(self):
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(self.url("/nope"))
        self.assertEqual(ctx.exception.code, 404)


if __name__ == "__main__":
    unittest.main()
