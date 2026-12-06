import _bootstrap  # noqa: F401  必须先于 ledwall 导入
"""预览服务测试：manifest/帧 PNG/点击接口的 HTTP 行为。"""

import json
import os
import shutil
import tempfile
import threading
import unittest
import urllib.request
from urllib.error import HTTPError

from ledwall.ffmpeg import probe
from ledwall.layout import load_layout
from ledwall.packetize import build
from ledwall.preview import serve
from ledwall.sample import generate


class PreviewServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not shutil.which("ffmpeg"):
            raise unittest.SkipTest("缺少 ffmpeg")
        cls.tmp = tempfile.mkdtemp(prefix="ledwall-preview-")
        assets = generate(os.path.join(cls.tmp, "assets"))
        cls.out = os.path.join(cls.tmp, "out")
        info = probe(assets["video"])
        layout = load_layout(assets["layout"], info["width"], info["height"])
        build(assets["video"], layout, cls.out)
        cls.server, cls.wall = serve(cls.out, "127.0.0.1", 0)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def _get(self, path):
        return urllib.request.urlopen(f"http://127.0.0.1:{self.port}{path}", timeout=10)

    def test_index_and_manifest(self):
        with self._get("/") as r:
            self.assertIn("text/html", r.headers["Content-Type"])
            self.assertIn(b"LED", r.read())
        with self._get("/manifest") as r:
            m = json.loads(r.read())
        self.assertEqual(m["frame_count"], 30)

    def test_frame_png(self):
        with self._get("/frame.png?frame=5") as r:
            body = r.read()
        self.assertEqual(body[:8], b"\x89PNG\r\n\x1a\n")

    def test_click_endpoint_matches_byte_offsets(self):
        with self._get("/click?frame=2&x=0&y=0") as r:
            info = json.loads(r.read())
        self.assertTrue(info["covered"])
        self.assertEqual(info["panel_id"], "P0")
        # P0 无旋转、top-left、raster：墙面 (0,0) 即板内第 0 像素
        self.assertEqual(info["intra_panel_pixel_index"], 0)
        self.assertEqual(info["frame_byte_offset"], 0)
        self.assertEqual((info["source_x"], info["source_y"]), (0, 0))

        # P0 右下角：板内最后一个像素
        with self._get("/click?frame=2&x=15&y=7") as r:
            info2 = json.loads(r.read())
        self.assertEqual(info2["intra_panel_pixel_index"], 127)
        self.assertEqual((info2["source_x"], info2["source_y"]), (15, 7))

    def test_click_uncovered(self):
        with self._get("/click?frame=0&x=10&y=20") as r:
            info = json.loads(r.read())
        self.assertFalse(info["covered"])

    def test_bad_frame_rejected(self):
        with self.assertRaises(HTTPError) as cm:
            self._get("/click?frame=999&x=0&y=0")
        self.assertEqual(cm.exception.code, 400)
        cm.exception.close()


if __name__ == "__main__":
    unittest.main()
