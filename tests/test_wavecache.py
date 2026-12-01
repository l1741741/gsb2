"""Fast unit tests for wavecache (standard library unittest).

Run from the repository root::

    python3 -m unittest discover -s tests -p "test_*.py" -v

The heavier end-to-end acceptance script lives in
``tests/verify_wavecache.py``.
"""

from __future__ import annotations

import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

from wavecache import synth  # noqa: E402
from wavecache.cache import (  # noqa: E402
    CacheInvalid,
    LevelReader,
    build_cache,
    validate_cache,
)
from wavecache.query import column_edges, query_peaks, query_raw_exact  # noqa: E402
from wavecache.wav import WavReader  # noqa: E402


class WaveCacheTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.work = Path(tempfile.mkdtemp(prefix="wavecache_unittest_"))
        cls.wav = cls.work / "pulses.wav"
        cls.fx = synth.pulse_fixture(cls.wav)
        cls.cd = cls.work / "pulses.wav.wavecache"
        cls.result = build_cache(cls.wav, cls.cd, chunk_frames=2048, base_bucket=128)
        cls.manifest = cls.result.manifest

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.work, ignore_errors=True)

    def test_reader_chunks_match_full_decode_and_alignment(self):
        with WavReader(self.wav) as w:
            self.assertEqual(w.info.channels, 2)
            self.assertEqual(w.info.frames, self.fx.frames)
            raw = w.read_raw_range(0, self.fx.frames)
            truth = w.decode(raw)
            for chunk in (1, 64, 4096):
                for pos, arrays in w.iter_decoded(chunk):
                    n = len(arrays[0])
                    for c in range(2):
                        self.assertEqual(list(arrays[c]),
                                         list(truth[c][pos:pos + n]))
            # Channel-specific pulses stay on their own time positions.
            self.assertEqual(truth[0][1000], 30000)
            self.assertEqual(truth[1][2500], -26000)
            self.assertEqual(truth[1][143100], 15000)

    def test_every_level_bucket_exact_including_tail(self):
        frames = self.fx.frames
        for lm in self.manifest["levels"]:
            span, nb = lm["span"], lm["buckets"]
            self.assertEqual(nb, (frames + span - 1) // span)
            with WavReader(self.wav) as w:
                truth = w.decode(w.read_raw_range(0, frames))
            with LevelReader(self.cd, lm) as lr:
                vals = lr.read_buckets(0, nb)
            for b in range(nb):
                a, z = b * span, min(frames, (b + 1) * span)
                for c in range(2):
                    seg = truth[c][a:z]
                    i = (b * 2 + c) * 2
                    self.assertEqual((vals[i], vals[i + 1]),
                                     (min(seg), max(seg)),
                                     f"L{lm['index']} bucket {b} ch{c}")

    def test_spikes_survive_at_top_level(self):
        top = self.manifest["levels"][-1]
        with LevelReader(self.cd, top) as lr:
            v = lr.read_buckets(0, top["buckets"])
        self.assertEqual((v[0], v[1]), (-24000, 30000))   # ch0
        self.assertEqual((v[2], v[3]), (-26000, 22000))   # ch1

    def test_non_aligned_query_stable_across_levels(self):
        with WavReader(self.wav) as w:
            S, E = 333, 140777
            for columns in (64, 256, 1500):
                q = query_peaks(w, self.manifest, S, E,
                               columns=columns, cache_dir=self.cd)
                edges = column_edges(S, E, q.columns)
                hits = [i for i, v in enumerate(q.max_i[0]) if v == 30000]
                self.assertTrue(hits, f"columns={columns}: pulse peak missing")
                ok = False
                for i in hits:
                    center = (edges[i] + edges[i + 1]) // 2
                    tol = (q.span or 0) + (E - S) / q.columns + 4
                    if abs(center - 1000) <= tol:
                        ok = True
                self.assertTrue(ok, f"columns={columns}: pulse jumped region")

    def test_raw_exact_matches_naive_oracle(self):
        with WavReader(self.wav) as w:
            S, E, C = 333, 140777, 377
            q = query_raw_exact(w, S, E, C)
            truth = w.decode(w.read_raw_range(0, self.fx.frames))
            edges = column_edges(S, E, C)
            for i in range(C):
                a, b = edges[i], edges[i + 1]
                for c in range(2):
                    seg = truth[c][a:b]
                    self.assertEqual(q.min_i[c][i], min(seg))
                    self.assertEqual(q.max_i[c][i], max(seg))

    def test_source_change_and_half_written_cache_invalid(self):
        # Mutation experiments run on a private copy so the shared fixture
        # used by the other tests stays untouched.
        mut_wav = self.work / "mutated.wav"
        mut_cd = self.work / "mutated.wav.wavecache"
        shutil.copy(self.wav, mut_wav)
        build_cache(mut_wav, mut_cd, chunk_frames=2048, base_bucket=128)

        # Same-size in-place edit with restored mtime -> SHA-256 catches it.
        with WavReader(mut_wav) as w:
            off = w.info.data_offset + 1000 * w.info.channels * w.info.sampwidth
        st = os.stat(mut_wav)
        with open(mut_wav, "r+b") as f:
            f.seek(off)
            old = f.read(1)
            f.seek(off)
            f.write(bytes([old[0] + 1]))
        os.utime(mut_wav, ns=(st.st_atime_ns, st.st_mtime_ns))
        with self.assertRaises(CacheInvalid):
            validate_cache(mut_wav, mut_cd)

        # Truncated level file in a copy of the valid shared cache -> invalid.
        bad = self.work / "bad_trunc"
        shutil.copytree(self.cd, bad)
        p = bad / "level_00.bin"
        with open(p, "r+b") as f:
            f.truncate(p.stat().st_size - 32)
        with self.assertRaises(CacheInvalid):
            validate_cache(self.wav, bad)

        # Garbled manifest -> invalid.
        bad2 = self.work / "bad_manifest"
        shutil.copytree(self.cd, bad2)
        (bad2 / "manifest.json").write_text("nope", encoding="utf-8")
        with self.assertRaises(CacheInvalid):
            validate_cache(self.wav, bad2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
