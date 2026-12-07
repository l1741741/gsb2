"""Tests for color-table loading and validation."""

import json
import os
import tempfile
import unittest

from materialmap.palette import PaletteError, load_palette


class PaletteTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="mmtest_")

    def _write(self, payload) -> str:
        path = os.path.join(self.tmp, "palette.json")
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(payload, handle)
        return path

    def test_object_form_with_hex_and_background(self) -> None:
        path = self._write(
            {
                "background_id": 7,
                "materials": [
                    {"id": 7, "name": "bg", "rgb": "#101010"},
                    {"id": 1, "name": "metal", "rgb": "#ff0000"},
                    {"id": 2, "name": "wood", "rgb": [0, 255, 0]},
                ],
            }
        )
        palette = load_palette(path)
        self.assertEqual(palette.background_id, 7)
        self.assertEqual(palette.by_id[1].rgb, (255, 0, 0))
        self.assertEqual(palette.exact_index[(0, 255, 0)], 2)

    def test_short_hex_and_auto_ids(self) -> None:
        path = self._write([{"name": "a", "rgb": "#f00"}, {"name": "b", "rgb": "#0f0"}])
        palette = load_palette(path)
        self.assertEqual([m.id for m in palette.materials], [0, 1])
        self.assertEqual(palette.by_id[0].rgb, (255, 0, 0))

    def test_duplicate_color_rejected(self) -> None:
        path = self._write(
            [
                {"id": 1, "rgb": [1, 2, 3]},
                {"id": 2, "rgb": [1, 2, 3]},
            ]
        )
        with self.assertRaises(PaletteError):
            load_palette(path)

    def test_duplicate_id_rejected(self) -> None:
        path = self._write(
            [
                {"id": 1, "rgb": [1, 2, 3]},
                {"id": 1, "rgb": [4, 5, 6]},
            ]
        )
        with self.assertRaises(PaletteError):
            load_palette(path)

    def test_background_must_exist(self) -> None:
        path = self._write({"background_id": 9, "materials": [{"id": 1, "rgb": "#000"}]})
        with self.assertRaises(PaletteError):
            load_palette(path)

    def test_bad_color_shape_rejected(self) -> None:
        path = self._write([{"id": 1, "rgb": "red"}])
        with self.assertRaises(PaletteError):
            load_palette(path)

    def test_cli_background_override(self) -> None:
        path = self._write(
            {
                "background_id": 0,
                "materials": [
                    {"id": 0, "rgb": "#000000"},
                    {"id": 1, "rgb": "#ffffff"},
                ],
            }
        )
        palette = load_palette(path, background_id=1)
        self.assertEqual(palette.background_id, 1)


if __name__ == "__main__":
    unittest.main()
