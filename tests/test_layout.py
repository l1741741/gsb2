import _bootstrap  # noqa: F401  必须先于 ledwall 导入
"""布板图校验测试：重复占位、越界、序号冲突、跨链设置隔离。"""

import copy
import json
import os
import tempfile
import unittest

from ledwall.layout import LayoutError, load_layout
from ledwall.sample import sample_layout


def base_layout():
    return copy.deepcopy(sample_layout())


def write_layout(layout):
    fd, path = tempfile.mkstemp(suffix=".json")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(layout, f, ensure_ascii=False)
    return path


class LayoutValidationTest(unittest.TestCase):
    SW, SH = 64, 48

    def test_sample_layout_is_valid(self):
        path = write_layout(base_layout())
        layout = load_layout(path, self.SW, self.SH)
        self.assertEqual(len(layout.panels), 6)
        self.assertEqual({c.chain_id for c in layout.chains.values()}, {"A", "B"})

    def test_duplicate_occupation(self):
        layout = base_layout()
        layout["panels"].append({
            "id": "DUP", "x": 4, "y": 10, "sx": 32, "sy": 24,
            "panel_width": 16, "panel_height": 8, "rotation": 0,
            "first_pixel": "top-left", "scan": "raster",
            "chain": "B", "chain_position": 3, "receiver": "RC-B",
        })
        path = write_layout(layout)
        with self.assertRaises(LayoutError) as cm:
            load_layout(path, self.SW, self.SH)
        self.assertTrue(any("重复占位" in e for e in cm.exception.errors))

    def test_wall_out_of_bounds(self):
        layout = base_layout()
        layout["panels"][0]["y"] = 20  # 8 高板从 y20 起，越出 24 高墙面
        path = write_layout(layout)
        with self.assertRaises(LayoutError) as cm:
            load_layout(path, self.SW, self.SH)
        self.assertTrue(any("越出墙面" in e for e in cm.exception.errors))

    def test_source_out_of_bounds(self):
        layout = base_layout()
        layout["panels"][0]["sx"] = 60  # 16 宽裁剪越出 64 宽素材
        path = write_layout(layout)
        with self.assertRaises(LayoutError) as cm:
            load_layout(path, self.SW, self.SH)
        self.assertTrue(any("源画面裁剪区" in e for e in cm.exception.errors))

    def test_chain_position_conflict(self):
        layout = base_layout()
        layout["panels"][1]["chain_position"] = 1  # 与 P0 在链 A 冲突
        path = write_layout(layout)
        with self.assertRaises(LayoutError) as cm:
            load_layout(path, self.SW, self.SH)
        self.assertTrue(any("序号" in e and "冲突" in e for e in cm.exception.errors))

    def test_unknown_chain_and_bad_enums(self):
        layout = base_layout()
        layout["panels"][0]["chain"] = "Z"
        layout["panels"][0]["first_pixel"] = "middle"
        layout["chains"][0]["color_order"] = "BGR"
        path = write_layout(layout)
        with self.assertRaises(LayoutError) as cm:
            load_layout(path, self.SW, self.SH)
        joined = " ".join(cm.exception.errors)
        self.assertIn("未定义的链", joined)
        self.assertIn("first_pixel", joined)
        self.assertIn("color_order", joined)

    def test_chain_settings_independent(self):
        # chain-set 只改目标链，另一条链的值保持不变（在临时副本上操作）
        from ledwall.__main__ import cmd_chain_set
        import argparse

        path = write_layout(base_layout())
        with open(path, encoding="utf-8") as f:
            before_a = next(c for c in json.load(f)["chains"] if c["id"] == "A")
        args = argparse.Namespace(
            layout=path, chain="B", brightness_max=80, color_order="RGB"
        )
        rc = cmd_chain_set(args)
        self.assertEqual(rc, 0)
        with open(path, encoding="utf-8") as f:
            after = json.load(f)
        chains = {c["id"]: c for c in after["chains"]}
        self.assertEqual(chains["B"]["brightness_max"], 80)
        self.assertEqual(chains["B"]["color_order"], "RGB")
        self.assertEqual(chains["A"], before_a)


if __name__ == "__main__":
    unittest.main()
