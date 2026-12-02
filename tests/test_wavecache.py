"""End-to-end unit tests for the wavecache offline pyramid tool.

Run from the repository root:

    python3 -m unittest discover -s tests -v

Everything is stdlib-only and runs against synthetic WAVs created in a
temporary directory (no binary fixtures, no network).
"""

from __future__ import annotations

import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
import wave

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, REPO_ROOT)

from wavecache.builder import build_cache  # noqa: E402
from wavecache.server import create_server  # noqa: E402
from wavecache.store import (  # noqa: E402
    HEADER_SIZE,
    CacheInvalid,
    CacheStore,
    SourceChanged,
)
from wavecache.synth import (  # noqa: E402
    BURST_L_POS,
    BURST_R_POS,
    PULSE_L_POS,
    PULSE_R_POS,
    write_pulse_wav,
)
from wavecache.wavio import WavReader, minmax_per_channel, read_wav_info  # noqa: E402

SR = 44100
DURATION = 2.0
TOTAL = int(round(SR * DURATION))  # 88200
BASE_W = 128
FLOAT_TOL = 2e-6


def write_raw_pcm_wav(path, sample_rate, channels, sampwidth, frames):
    """Write a WAV from per-frame integer tuples for exotic bit depths."""
    with wave.open(path, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(sampwidth)
        wf.setframerate(sample_rate)
        buf = bytearray()
        for left, right in frames:
            for value in (left, right):
                if sampwidth == 1:  # unsigned 8-bit
                    buf.append(value & 0xFF)
                elif sampwidth == 2:
                    buf += struct.pack("<h", value)
                elif sampwidth == 3:
                    value &= 0xFFFFFF
                    buf += bytes((value & 0xFF, (value >> 8) & 0xFF, (value >> 16) & 0xFF))
                elif sampwidth == 4:
                    buf += struct.pack("<i", value)
                else:  # pragma: no cover
                    raise ValueError(sampwidth)
        wf.writeframes(bytes(buf))
    return path


class WaveCacheTestCase(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.mkdtemp(prefix="wvc-test-")
        self.wav = os.path.join(self.work, "pulse_stereo.wav")
        write_pulse_wav(self.wav, sample_rate=SR, seconds=DURATION, variant=0)
        self.cache_dir = self.wav + ".wavecache"
        self.result = build_cache(self.wav, self.cache_dir)
        self.store = CacheStore.open(cache_dir=self.cache_dir, verify_checksums=True)

    def tearDown(self):
        shutil.rmtree(self.work, ignore_errors=True)

    # -- requirement 1: chunked WAV reading / channel alignment ----------

    def test_wav_info_and_single_frame_alignment(self):
        info = read_wav_info(self.wav)
        self.assertEqual(info.sample_rate, SR)
        self.assertEqual(info.channels, 2)
        self.assertEqual(info.sampwidth, 2)
        self.assertEqual(info.total_frames, TOTAL)
        self.assertEqual(info.block_align, 4)

        with WavReader(self.wav) as r:
            # The known positive pulse lives only on L at PULSE_L_POS.
            s = r.read_frames(PULSE_L_POS, 1)
            self.assertGreaterEqual(s[0], 0.9999)   # L
            self.assertLess(abs(s[1]), 0.1)        # R is only the sine bed
            # The known negative pulse lives only on R at PULSE_R_POS.
            s = r.read_frames(PULSE_R_POS, 1)
            self.assertLessEqual(s[1], -0.9999)  # R is interleaved index 1
            self.assertLess(abs(s[0]), 0.1)     # L is only the sine bed

    def test_supported_bit_depths_decode(self):
        for sampwidth, hi_val, lo_val, hi_norm, lo_norm in [
            (1, 255, 0, 127 / 128, -1.0),
            (2, 32767, -32768, 32767 / 32768, -1.0),
            (3, 8388607, -8388608, 8388607 / 8388608, -1.0),
            (4, 2147483647, -2147483648, 2147483647 / 2147483648, -1.0),
        ]:
            path = os.path.join(self.work, f"fmt_{sampwidth}.wav")
            # frame 0: L=max, R=min ; frame 1: center-ish values
            frames = [(hi_val, lo_val), (0 if sampwidth != 1 else 128,
                                         0 if sampwidth != 1 else 128)]
            write_raw_pcm_wav(path, 8000, 2, sampwidth, frames)
            info = read_wav_info(path)
            self.assertEqual(info.sampwidth, sampwidth)
            with WavReader(path) as r:
                samples = r.read_frames(0, 2)
            self.assertAlmostEqual(samples[0], hi_norm, delta=1e-6,
                                   msg=f"depth {sampwidth} max")
            self.assertAlmostEqual(samples[1], lo_norm, delta=1e-6,
                                   msg=f"depth {sampwidth} min")
            # Building + querying works for every supported depth.
            cdir = path + ".wavecache"
            build_cache(path, cdir, base_bucket_frames=4)
            store = CacheStore.open(cache_dir=cdir)
            env = store.query(0, 2, pixels=8)
            self.assertEqual(env.level, None)  # span < base*pixels -> raw
            point = env.points[0]
            self.assertAlmostEqual(point.hi[0], hi_norm, delta=1e-5)
            self.assertAlmostEqual(point.lo[1], lo_norm, delta=1e-5)

    def test_streaming_chunks_cover_file_exactly(self):
        with WavReader(self.wav) as r:
            seen = 0
            offsets = []
            for off, samples in r.iter_chunks(4096):
                offsets.append(off)
                self.assertEqual(len(samples) % 2, 0)
                seen += len(samples) // 2
            self.assertEqual(seen, TOTAL)
            self.assertEqual(offsets[0], 0)
            last_end = offsets[-1] + min(4096, TOTAL - offsets[-1])
            self.assertEqual(last_end, TOTAL)

    # -- requirement 2: multi-level pyramid, spikes + tail --------------

    def test_levels_are_nested_doubling_grids(self):
        levels = self.store.manifest["levels"]
        widths = [int(lv["bucket_frames"]) for lv in levels]
        self.assertEqual(widths[0], BASE_W)
        for a, b in zip(widths, widths[1:]):
            self.assertEqual(b, a * 2)
        # Every level claims the correct ceil() bucket count and files exist.
        for lv in levels:
            w = int(lv["bucket_frames"])
            self.assertEqual(lv["buckets"], (TOTAL + w - 1) // w)
            self.assertTrue(os.path.isfile(os.path.join(self.cache_dir, lv["file"])))

    def test_pulses_survive_at_every_level_and_keep_channels_separate(self):
        for lv in self.store.manifest["levels"]:
            w = int(lv["bucket_frames"])
            records = self.store._read_records(lv, 0, int(lv["buckets"]) - 1)
            # L positive pulse at PULSE_L_POS.
            b_l = PULSE_L_POS // w
            lo_l, hi_l = records[b_l]
            self.assertGreater(hi_l[0], 0.999,
                              f"L pulse lost at L{lv['level']} w={w}")
            self.assertLess(abs(lo_l[1]), 0.2,
                            f"R channel contaminated by L pulse at L{lv['level']}")
            # R negative pulse at PULSE_R_POS.
            b_r = PULSE_R_POS // w
            lo_r, hi_r = records[b_r]
            self.assertLess(lo_r[1], -0.999,
                            f"R pulse lost at L{lv['level']} w={w}")
            self.assertLess(abs(hi_r[0]), 0.2,
                            f"L channel contaminated by R pulse at L{lv['level']}")

    def test_nested_levels_aggregate_children_exactly(self):
        """L1 bucket b must equal min/max combine of L0 buckets 2b, 2b+1."""
        l0 = self.store.manifest["levels"][0]
        l1 = self.store.manifest["levels"][1]
        rec0 = self.store._read_records(l0, 0, int(l0["buckets"]) - 1)
        rec1 = self.store._read_records(l1, 0, int(l1["buckets"]) - 1)
        ch = 2
        for b, (lo1, hi1) in enumerate(rec1):
            children = [rec0[2 * b]]
            if 2 * b + 1 < len(rec0):
                children.append(rec0[2 * b + 1])
            for c in range(ch):
                expect_lo = min(child[0][c] for child in children)
                expect_hi = max(child[1][c] for child in children)
                self.assertAlmostEqual(lo1[c], expect_lo, delta=1e-7)
                self.assertAlmostEqual(hi1[c], expect_hi, delta=1e-7)

    def test_tail_partial_bucket_is_preserved_at_every_level(self):
        with WavReader(self.wav) as reader:
            for lv in self.store.manifest["levels"]:
                w = int(lv["bucket_frames"])
                count = int(lv["buckets"])
                tail_start = (count - 1) * w
                self.assertLess(tail_start, TOTAL)
                records = self.store._read_records(lv, count - 1, count - 1)
                lo, hi = records[0]
                samples = reader.read_frames(tail_start, TOTAL - tail_start)
                ref_lo, ref_hi = minmax_per_channel(samples, 2)
                for c in range(2):
                    self.assertAlmostEqual(lo[c], ref_lo[c], delta=FLOAT_TOL,
                                           msg=f"tail L{lv['level']} ch{c}")
                    self.assertAlmostEqual(hi[c], ref_hi[c], delta=FLOAT_TOL,
                                           msg=f"tail L{lv['level']} ch{c}")

    def test_burst_positions_present(self):
        env = self.store.query(BURST_L_POS - 2, BURST_L_POS + 8, pixels=64)
        merged_hi_l = max(p.hi[0] for p in env.points)
        self.assertGreater(merged_hi_l, 0.59)
        env = self.store.query(BURST_R_POS - 2, BURST_R_POS + 6, pixels=64)
        merged_lo_r = min(p.lo[1] for p in env.points)
        self.assertLess(merged_lo_r, -0.79)

    # -- requirement 3: arbitrary intervals / zoom, exact output --------

    INTERVALS = [
        (0, TOTAL),
        (10000, 12347),          # non-aligned, ends just after L pulse
        (PULSE_L_POS, PULSE_L_POS + 1),  # exactly one frame
        (12340, 12350),
        (PULSE_R_POS, PULSE_R_POS + 1),
        (TOTAL - 100, TOTAL),    # tail interval
        (7, TOTAL - 7),          # weird both ends
        (BURST_L_POS - 2, BURST_L_POS + 6),
        (BURST_R_POS - 2, BURST_R_POS + 4),
        (PULSE_L_POS, PULSE_R_POS),
    ]
    PIXELS = [1, 37, 128, 300, 1200]

    def test_query_points_tile_and_match_pcm_oracle(self):
        with WavReader(self.wav) as reader:
            for start, end in self.INTERVALS:
                for pixels in self.PIXELS:
                    env = self.store.query(start, end, pixels)
                    label = f"[{start},{end}) px={pixels} level={env.level}"
                    self.assertEqual(env.start_frame, start, label)
                    self.assertEqual(env.end_frame, end, label)
                    self.assertTrue(env.points, label)
                    # Exact tiling of the requested interval.
                    self.assertEqual(env.points[0].t0, start, label)
                    self.assertEqual(env.points[-1].t1, end, label)
                    for a, b in zip(env.points, env.points[1:]):
                        self.assertEqual(a.t1, b.t0, f"gap/overlap: {label}")
                    # Every point's min/max must equal a direct PCM decode of
                    # its own absolute frame range (cache f32 tolerance).
                    for p in env.points:
                        samples = reader.read_frames(p.t0, p.t1 - p.t0)
                        ref_lo, ref_hi = minmax_per_channel(samples, 2)
                        for c in range(2):
                            self.assertAlmostEqual(p.lo[c], ref_lo[c], delta=FLOAT_TOL,
                                                   msg=f"lo {label} point {p}")
                            self.assertAlmostEqual(p.hi[c], ref_hi[c], delta=FLOAT_TOL,
                                                   msg=f"hi {label} point {p}")
                        for v in (*p.lo, *p.hi):
                            self.assertFalse(
                                v != v or v in (float("inf"), float("-inf")),
                                f"non-finite value in {label}",
                            )

    def test_cross_level_same_position_does_not_jump(self):
        """Around the L pulse, every zoom/level keeps the pulse in a point
        whose absolute range contains the exact pulse frame."""
        start, end = 12000, 12800
        for pixels in [1, 2, 8, 32, 64, 128, 256, 512, 2000, 9000]:
            env = self.store.query(start, end, pixels)
            containing = [p for p in env.points if p.t0 <= PULSE_L_POS < p.t1]
            self.assertEqual(len(containing), 1, f"px={pixels}")
            p = containing[0]
            self.assertGreater(p.hi[0], 0.999, f"pulse missing px={pixels} L{env.level}")
            # The pulse's normalized position inside the query window is the
            # same absolute fact at every level.
            rel = (PULSE_L_POS - start) / (end - start)
            self.assertAlmostEqual(rel, 345 / 800, places=9)

    def test_query_rejects_bad_interval(self):
        with self.assertRaises(ValueError):
            self.store.query(100, 50, 100)
        with self.assertRaises(ValueError):
            self.store.query(-1, 100, 100)
        with self.assertRaises(ValueError):
            self.store.query(0, TOTAL + 1, 100)

    def test_chunk_size_does_not_change_cache_bytes(self):
        other = os.path.join(self.work, "chunk_small.wav.wavecache")
        # chunk_frames=1000 -> read chunk aligned to 896 frames (multiple of 128)
        build_cache(self.wav, other, chunk_frames=1000)
        a = CacheStore.open(cache_dir=self.cache_dir, verify_checksums=False)
        b = CacheStore.open(cache_dir=other, verify_checksums=False)
        for ma, mb in zip(a.manifest["levels"], b.manifest["levels"]):
            pa = os.path.join(self.cache_dir, ma["file"])
            pb = os.path.join(other, mb["file"])
            with open(pa, "rb") as fa, open(pb, "rb") as fb:
                self.assertEqual(fa.read(), fb.read(),
                                 f"level {ma['level']} differs across chunk sizes")

    # -- requirement 4: invalidation -------------------------------------

    def test_source_modification_detected_and_query_refuses(self):
        self.store.check_source()  # must not raise
        # Overwrite the same path with a detectably different file (3 s,
        # variant marker) -> size + mtime change.
        write_pulse_wav(self.wav, sample_rate=SR, seconds=3.0, variant=1)
        with self.assertRaises(SourceChanged):
            self.store.check_source()
        with self.assertRaises(SourceChanged):
            self.store.query(0, 1000, 100)
        # Strong hash verification also catches content changes.
        with self.assertRaises(SourceChanged):
            self.store.verify_source_hash()

    def test_truncated_level_file_detected(self):
        target = os.path.join(self.cache_dir, "levels", "level_02.bin")
        if not os.path.exists(target):
            target = os.path.join(self.cache_dir, self.store.manifest["levels"][1]["file"])
        size = os.path.getsize(target)
        with open(target, "r+b") as fh:
            fh.truncate(max(HEADER_SIZE, size - 120))
        with self.assertRaises(CacheInvalid):
            CacheStore.open(cache_dir=self.cache_dir, verify_checksums=True)
        # Exact size/layout validation runs even when checksum verification
        # is skipped, so a truncated file is rejected at open time too.
        with self.assertRaises(CacheInvalid):
            CacheStore.open(cache_dir=self.cache_dir, verify_checksums=False)

    def test_byte_flip_checksum_mismatch(self):
        target = os.path.join(self.cache_dir, self.store.manifest["levels"][0]["file"])
        with open(target, "r+b") as fh:
            fh.seek(HEADER_SIZE + 8)  # inside first record
            byte = fh.read(1)
            fh.seek(HEADER_SIZE + 8)
            fh.write(bytes([byte[0] ^ 0xFF]))
        with self.assertRaises(CacheInvalid):
            CacheStore.open(cache_dir=self.cache_dir, verify_checksums=True)

    def test_missing_manifest_is_invalid(self):
        os.remove(os.path.join(self.cache_dir, "manifest.json"))
        with self.assertRaises(CacheInvalid):
            CacheStore.open(cache_dir=self.cache_dir)

    def test_half_written_temp_dir_does_not_poison_live_cache(self):
        # A crashed build leaves a tmp directory with partial content.
        tmp = os.path.join(self.work, f".{os.path.basename(self.cache_dir)}.tmp-dead")
        os.makedirs(os.path.join(tmp, "levels"))
        with open(os.path.join(tmp, "levels", "level_00.bin"), "wb") as fh:
            fh.write(b"WVC1" + b"\x00" * 30)
        # Live cache still opens and queries correctly.
        store = CacheStore.open(cache_dir=self.cache_dir, verify_checksums=True)
        env = store.query(PULSE_L_POS - 2, PULSE_L_POS + 3, pixels=20)
        self.assertGreater(max(p.hi[0] for p in env.points), 0.99)

    # -- CLI --------------------------------------------------------------

    def test_cli_verify_and_query(self):
        env = os.environ.copy()
        env["PYTHONPATH"] = REPO_ROOT
        ok = subprocess.run(
            [sys.executable, "-m", "wavecache.cli", "verify", self.wav],
            cwd=REPO_ROOT, env=env, capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(ok.returncode, 0, ok.stderr + ok.stdout)

        q = subprocess.run(
            [sys.executable, "-m", "wavecache.cli", "query", self.wav,
             "--start", f"{(PULSE_L_POS - 5) / SR:.6f}",
             "--end", f"{(PULSE_L_POS + 5) / SR:.6f}",
             "--pixels", "64"],
            cwd=REPO_ROOT, env=env, capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(q.returncode, 0, q.stderr)
        payload = json.loads(q.stdout)
        self.assertEqual(payload["sample_rate"], SR)
        self.assertTrue(payload["points"])
        self.assertGreater(max(p["max"][0] for p in payload["points"]), 0.999)

        # Corrupt the cache -> verify must fail with exit code 1.
        lv = self.store.manifest["levels"][0]["file"]
        with open(os.path.join(self.cache_dir, lv), "r+b") as fh:
            fh.truncate(20)
        bad = subprocess.run(
            [sys.executable, "-m", "wavecache.cli", "verify", self.wav],
            cwd=REPO_ROOT, env=env, capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(bad.returncode, 1)
        self.assertIn("INVALID", bad.stderr)


class ServerApiTestCase(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.mkdtemp(prefix="wvc-server-")
        self.wav = os.path.join(self.work, "serve_case.wav")
        write_pulse_wav(self.wav, sample_rate=SR, seconds=DURATION, variant=0)
        self.httpd = create_server(self.wav, host="127.0.0.1", port=0)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.port}"

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)
        shutil.rmtree(self.work, ignore_errors=True)

    def _get(self, path):
        return urllib.request.urlopen(self.base + path, timeout=30)

    def test_static_viewer_and_info_and_envelope(self):
        html = self._get("/").read().decode("utf-8")
        self.assertIn("多级波形缓存查看器", html)
        js = self._get("/wave.js").read().decode("utf-8")
        self.assertIn("anchorZoom", js)
        css = self._get("/styles.css").read().decode("utf-8")
        self.assertIn("--accent", css)

        info = json.loads(self._get("/api/info").read())
        self.assertEqual(info["wav"]["total_frames"], TOTAL)
        self.assertTrue(info["cache"]["valid"])
        self.assertGreaterEqual(len(info["cache"]["levels"]), 4)

        body = self._get(
            f"/api/envelope?start_frame={PULSE_L_POS - 3}&end_frame={PULSE_L_POS + 4}&pixels=40"
        ).read()
        env = json.loads(body)
        self.assertTrue(env["points"])
        self.assertGreater(max(p["max"][0] for p in env["points"]), 0.999)
        # Strict JSON must not contain NaN/Infinity.
        self.assertNotIn(b"NaN", body)
        self.assertNotIn(b"Infinity", body)

    def test_stale_returns_409_then_rebuild_recovers(self):
        # Source replaced with a different-length variant.
        write_pulse_wav(self.wav, sample_rate=SR, seconds=3.0, variant=1)

        info = json.loads(self._get("/api/info").read())
        self.assertFalse(info["cache"]["valid"])
        self.assertIn("changed", info["cache"]["stale_reason"])

        with self.assertRaises(urllib.error.HTTPError) as cm:
            self._get("/api/envelope?start_frame=0&end_frame=1000&pixels=100")
        self.assertEqual(cm.exception.code, 409)
        err = json.loads(cm.exception.read())
        cm.exception.close()
        self.assertEqual(err["error"], "source_changed")

        # Rebuild through the API; the service must serve new material.
        req = urllib.request.Request(self.base + "/api/rebuild", data=b"", method="POST")
        rebuilt = json.loads(urllib.request.urlopen(req, timeout=180).read())
        self.assertTrue(rebuilt["ok"])
        self.assertEqual(rebuilt["wav"]["total_frames"], 3 * SR)
        self.assertTrue(rebuilt["cache"]["valid"])

        # variant=1 extra marker pulse is at total-2000+100 = 130400,
        # L=-1 / R=+1.
        env = json.loads(self._get(
            "/api/envelope?start_frame=130397&end_frame=130404&pixels=50"
        ).read())
        containing = [p for p in env["points"] if p["t0"] <= 130400 < p["t1"]]
        self.assertEqual(len(containing), 1)
        self.assertLess(containing[0]["min"][0], -0.99)
        self.assertGreater(containing[0]["max"][1], 0.99)


if __name__ == "__main__":
    unittest.main(verbosity=2)
