import unittest
from datetime import date
from fractions import Fraction
from pathlib import Path

from vsync.manifest import Manifest, Camera, FileEntry
from vsync.timecode import spec_for
from vsync.timeline import Project, Segment, build_project

D = date(2026, 11, 30)


def make_manifest():
    spec = spec_for("25")
    a_files = [
        FileEntry(id="A1", path=Path("/nonexistent/A1.mp4"),
                  program_start_text="2026-11-30 23:59:56:00", camera_id="A",
                  anchor_coord=Fraction(86396)),
        FileEntry(id="A2", path=Path("/nonexistent/A2.mp4"),
                  program_start_text="2026-11-30 23:59:58:00", camera_id="A",
                  anchor_coord=Fraction(86398)),
        FileEntry(id="A3", path=Path("/nonexistent/A3.mp4"),
                  program_start_text="2026-12-01 00:00:12:00", camera_id="A",
                  anchor_coord=Fraction(86412)),
    ]
    b_files = [
        FileEntry(id="B1", path=Path("/nonexistent/B1.mp4"),
                  program_start_text="2026-11-30 23:59:55:00", camera_id="B",
                  anchor_coord=Fraction(86395)),
    ]
    return Manifest(path=Path("manifest.json"), project="t", program_date=D, spec=spec,
                    cameras=[Camera(id="A", label="A", files=a_files),
                             Camera(id="B", label="B", files=b_files)])


def synthetic_project():
    m = make_manifest()
    segs = [
        Segment("A", "A", "A1", Path("A1.mp4"), Fraction(86396), Fraction(25), Fraction(6)),
        Segment("A", "A", "A2", Path("A2.mp4"), Fraction(86398), Fraction(25), Fraction(4)),
        Segment("A", "A", "A3", Path("A3.mp4"), Fraction(86412), Fraction(25), Fraction(6)),
        Segment("B", "B", "B1", Path("B1.mp4"), Fraction(86395), Fraction(30000, 1001),
                Fraction(240) / Fraction(30000, 1001)),
    ]
    return Project(manifest=m, segments=segs)


class TestTimeline(unittest.TestCase):
    def test_overlap_returns_all_candidates(self):
        p = synthetic_project()
        matches = p.matches_at("A", Fraction(86399))
        self.assertEqual([m.segment.file_id for m in matches], ["A1", "A2"])
        # Frame indices use each file's own grid, not the program nominal TC.
        by = {m.segment.file_id: m.frame_index for m in matches}
        self.assertEqual(by, {"A1": 75, "A2": 25})

    def test_half_open_boundary_ownership(self):
        p = synthetic_project()
        # Exactly at A1/A2 end (86402) neither owns the instant.
        self.assertEqual(p.matches_at("A", Fraction(86402)), [])
        # Just before, A1 last frame index 149.
        m = p.matches_at("A", Fraction(86401) + Fraction(24, 25))
        self.assertEqual([x.segment.file_id for x in m], ["A1", "A2"])
        self.assertEqual({x.segment.file_id: x.frame_index for x in m},
                         {"A1": 149, "A2": 99})

    def test_gap_analysis(self):
        p = synthetic_project()
        ana = {a.camera_id: a for a in p.analysis()}
        self.assertEqual(len(ana["A"].gaps), 1)
        g = ana["A"].gaps[0]
        self.assertEqual((g.start, g.end), (Fraction(86402), Fraction(86412)))
        # Immediate predecessor is the last segment ending at the gap start
        # (A2, which overlapped A1 up to the same boundary).
        self.assertEqual((g.before, g.after), ("A2", "A3"))
        self.assertTrue(any(set(o.file_ids) == {"A1", "A2"} for o in ana["A"].overlaps))

    def test_non_integer_rate_mapping(self):
        p = synthetic_project()
        m = p.matches_at("B", Fraction(86400))
        self.assertEqual(len(m), 1)
        # 5 seconds * 29.970024 -> floor 149 (not the nominal 150).
        self.assertEqual(m[0].frame_index, 149)

    def test_find_result_dates(self):
        p = synthetic_project()
        r = p.find("2026-12-01T00:00:00:00")
        self.assertEqual(r.missing, [])  # A overlap + B1 all cover midnight
        a_cam = next(c for c in r.cameras if c["camera_id"] == "A")
        self.assertEqual(len(a_cam["matches"]), 2)
        for m in a_cam["matches"]:
            self.assertIn("2026-12-01", m["program_time"])


if __name__ == "__main__":
    unittest.main()
