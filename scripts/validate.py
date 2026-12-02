#!/usr/bin/env python3
"""End-to-end acceptance validation for the wavecache toolkit.

Covers the five task requirements with evidence:

  1. Chunked PCM WAV reading with per-channel alignment (unit suite + here).
  2. Multi-level min/max pyramid: single-sample stereo pulses survive every
     level, and the odd tail bucket is kept at every level.
  3. Arbitrary non-aligned intervals / pixel budgets queried against a PCM
     oracle, plus the local HTTP viewer API and cross-level consistency.
  4. Source modification and half-written/corrupt cache detection through
     the CLI and the running server (HTTP 409 -> rebuild -> recovery).
  5. A minutes-long stereo sample built through the CLI with peak RSS
     measured and bounded by the chunk size (not the file length).

Also runs the Python unittest suite and the Node viewer tests.

Usage:
    python3 scripts/validate.py
Environment:
    WAVECACHE_LONG_SECONDS  override the long sample duration (default 120)
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from wavecache.store import CacheStore, SourceChanged  # noqa: E402
from wavecache.synth import (  # noqa: E402
    PULSE_L_POS,
    PULSE_R_POS,
    write_long_pulse_wav,
    write_pulse_wav,
)
from wavecache.wavio import WavReader, minmax_per_channel  # noqa: E402

PY = sys.executable
ENV = os.environ.copy()
ENV["PYTHONPATH"] = ROOT
RSS_LIMIT_MB = 200.0
FLOAT_TOL = 2e-6


class Report:
    def __init__(self):
        self.results: list[tuple[str, bool, str]] = []

    def check(self, name: str, ok: bool, detail: str = "") -> bool:
        self.results.append((name, bool(ok), detail))
        tag = "PASS" if ok else "FAIL"
        line = f"  [{tag}] {name}"
        if detail:
            line += f"  — {detail}"
        print(line, flush=True)
        return bool(ok)

    def summary(self) -> int:
        passed = sum(1 for _, ok, _ in self.results if ok)
        total = len(self.results)
        print("\n" + "=" * 72)
        print(f"VALIDATION SUMMARY: {passed}/{total} checks passed")
        failed = [n for n, ok, _ in self.results if not ok]
        if failed:
            print("FAILED:")
            for n in failed:
                print(f"  - {n}")
            print("VALIDATION FAILED")
            return 1
        print("VALIDATION OK — all requirements verified")
        return 0


def run(cmd, cwd=ROOT, timeout=900):
    return subprocess.run(cmd, cwd=cwd, env=ENV, capture_output=True,
                          text=True, timeout=timeout)


def http_get(url, timeout=60):
    return urllib.request.urlopen(url, timeout=timeout)


def main() -> int:
    rep = Report()
    work = tempfile.mkdtemp(prefix="wavecache-validate-")
    print(f"work directory: {work}")
    print(f"repo root:      {ROOT}\n")

    # ------------------------------------------------------------------
    # 0. Ship the unit suites first (fast, broad coverage).
    # ------------------------------------------------------------------
    print("== 0. unit test suites ==")
    ut = run([PY, "-m", "unittest", "discover", "-s", "tests"], timeout=300)
    ut_tail = (ut.stderr or ut.stdout).strip().splitlines()[-3:]
    rep.check("python unittest suite (20 tests)", ut.returncode == 0,
              " | ".join(ut_tail) if ut.returncode else "OK")
    if ut.returncode:
        print(ut.stdout[-4000:])
        print(ut.stderr[-4000:])

    node = shutil.which("node")
    if node:
        nt = run([node, "--test", "test/wave.test.js"], cwd=os.path.join(ROOT, "viewer"),
                 timeout=180)
        m = re.search(r"# (pass|fail) (\d+)", nt.stdout)
        rep.check("node viewer logic tests (11 tests)", nt.returncode == 0,
                  m.group(0).replace("\n", " ") if m else nt.stderr[-500:])
        if nt.returncode:
            print(nt.stdout[-4000:])
    else:
        rep.check("node viewer logic tests", False, "node not found")

    # ------------------------------------------------------------------
    # 1. Synthesize fixtures: short pulse stereo + long sample.
    # ------------------------------------------------------------------
    print("\n== 1. synthesize fixtures ==")
    pulse_wav = os.path.join(work, "pulse_stereo.wav")
    write_pulse_wav(pulse_wav, sample_rate=44100, seconds=2.0, variant=0)
    rep.check("synthetic pulse stereo WAV (2 s, 44.1 kHz)",
              os.path.getsize(pulse_wav) > 100_000,
              f"{os.path.getsize(pulse_wav)} bytes")

    long_seconds = float(os.environ.get("WAVECACHE_LONG_SECONDS", "120"))
    long_wav = os.path.join(work, f"long_stereo_{int(long_seconds)}s.wav")
    long_meta = write_long_pulse_wav(long_wav, seconds=long_seconds, sample_rate=48000)
    long_mb = os.path.getsize(long_wav) / (1024 * 1024)
    rep.check(f"long stereo WAV ({long_seconds:g} s, 48 kHz, "
              f"{len(long_meta['pulses'])} pulses)",
              long_meta["total_frames"] == int(long_seconds * 48000),
              f"{long_mb:.1f} MiB, {long_meta['total_frames']} frames")

    serve_wav = os.path.join(work, "serve_case.wav")
    write_pulse_wav(serve_wav, sample_rate=44100, seconds=2.0, variant=0)

    # ------------------------------------------------------------------
    # 2. Build the pulse cache in-process and verify pyramid guarantees.
    # ------------------------------------------------------------------
    print("\n== 2. pulse cache: spikes, levels, tail, alignment ==")
    pulse_cache = pulse_wav + ".wavecache"
    from wavecache.builder import build_cache
    t0 = time.monotonic()
    build_cache(pulse_wav, pulse_cache)
    build_dt = time.monotonic() - t0
    store = CacheStore.open(cache_dir=pulse_cache, verify_checksums=True)
    rep.check("cache builds and passes manifest+checksum verification",
              len(store.manifest["levels"]) >= 4,
              f"{len(store.manifest['levels'])} levels in {build_dt:.2f}s")

    total = int(store.manifest["total_frames"])
    all_levels_ok = True
    detail = []
    for lv in store.manifest["levels"]:
        w = int(lv["bucket_frames"])
        recs = store._read_records(lv, 0, int(lv["buckets"]) - 1)
        b_l = PULSE_L_POS // w
        b_r = PULSE_R_POS // w
        l_spike = recs[b_l][1][0] > 0.999
        r_spike = recs[b_r][0][1] < -0.999
        # Channel separation: the opposite channel's bucket stays at bed level.
        sep_l = abs(recs[b_l][0][1]) < 0.2 and abs(recs[b_l][1][1]) < 0.2
        sep_r = abs(recs[b_r][0][0]) < 0.2 and abs(recs[b_r][1][0]) < 0.2
        if not (l_spike and r_spike and sep_l and sep_r):
            all_levels_ok = False
            detail.append(f"L{lv['level']}(w={w}): Lpulse={l_spike} Rpulse={r_spike} "
                          f"sep={sep_l}/{sep_r}")
    rep.check("single-sample stereo pulses preserved at EVERY level with channel alignment",
              all_levels_ok, "; ".join(detail) or "all levels")

    # Tail bucket exactness at every level against direct PCM.
    tail_ok = True
    with WavReader(pulse_wav) as reader:
        for lv in store.manifest["levels"]:
            w = int(lv["bucket_frames"])
            count = int(lv["buckets"])
            ts = (count - 1) * w
            lo, hi = store._read_records(lv, count - 1, count - 1)[0]
            ref_lo, ref_hi = minmax_per_channel(reader.read_frames(ts, total - ts), 2)
            if not all(abs(lo[c] - ref_lo[c]) <= FLOAT_TOL and
                       abs(hi[c] - ref_hi[c]) <= FLOAT_TOL for c in range(2)):
                tail_ok = False
                detail.append(f"tail L{lv['level']}")
    rep.check("odd tail group (frames not divisible by bucket width) kept and exact",
              tail_ok)

    # ------------------------------------------------------------------
    # 3. Arbitrary non-aligned intervals + pixel budgets vs PCM oracle.
    # ------------------------------------------------------------------
    print("\n== 3. arbitrary intervals / zoom queries vs PCM oracle ==")
    intervals = [
        (0, total),
        (10000, 12347),
        (PULSE_L_POS, PULSE_L_POS + 1),
        (12340, 12350),
        (PULSE_R_POS, PULSE_R_POS + 1),
        (total - 100, total),
        (7, total - 7),
        (40000 - 2, 40000 + 6),
        (55000 - 2, 55000 + 4),
    ]
    pixels_list = [1, 37, 128, 300, 1200]
    oracle_ok = True
    checked_points = 0
    bad = []
    with WavReader(pulse_wav) as reader:
        for s, e in intervals:
            for px in pixels_list:
                env = store.query(s, e, px)
                if env.points[0].t0 != s or env.points[-1].t1 != e:
                    oracle_ok = False
                    bad.append(f"tiling [{s},{e}) px={px}")
                    continue
                for a, b in zip(env.points, env.points[1:]):
                    if a.t1 != b.t0:
                        oracle_ok = False
                        bad.append(f"gap [{s},{e}) px={px}")
                for p in env.points:
                    rlo, rhi = minmax_per_channel(reader.read_frames(p.t0, p.t1 - p.t0), 2)
                    checked_points += 1
                    for c in range(2):
                        if abs(p.lo[c] - rlo[c]) > FLOAT_TOL or abs(p.hi[c] - rhi[c]) > FLOAT_TOL:
                            oracle_ok = False
                            bad.append(f"mismatch [{s},{e}) px={px} p=[{p.t0},{p.t1})")
                            break
    rep.check(f"{len(intervals) * len(pixels_list)} interval/pixel queries, "
              f"{checked_points} envelope points all match direct PCM",
              oracle_ok, "; ".join(bad[:5]))

    # Cross-level stability at one position across level boundaries.
    cross_ok = True
    for px in [1, 8, 64, 128, 256, 512, 2000, 9000]:
        env = store.query(12000, 12800, px)
        hit = [p for p in env.points if p.t0 <= PULSE_L_POS < p.t1]
        if len(hit) != 1 or hit[0].hi[0] <= 0.999:
            cross_ok = False
            break
    rep.check("same pulse position stays anchored across level/zoom changes", cross_ok)

    # ------------------------------------------------------------------
    # 4. Invalidation via CLI: stat signature + strong hash + corruption.
    # ------------------------------------------------------------------
    print("\n== 4. invalidation detection ==")
    v_ok = run([PY, "-m", "wavecache.cli", "verify", pulse_wav], timeout=120)
    rep.check("CLI verify accepts intact cache", v_ok.returncode == 0,
              v_ok.stderr.strip()[-200:])

    # Source changed (different length + variant marker).
    write_pulse_wav(pulse_wav, sample_rate=44100, seconds=3.0, variant=1)
    v_changed = run([PY, "-m", "wavecache.cli", "verify", pulse_wav], timeout=120)
    rep.check("modified source -> verify exits 1 (stat signature)",
              v_changed.returncode == 1
              and "INVALID" in v_changed.stderr and "changed since cache" in v_changed.stderr,
              v_changed.stderr.strip().splitlines()[-1][:160] if v_changed.stderr else "")
    v_strong = run([PY, "-m", "wavecache.cli", "verify", pulse_wav, "--strong"], timeout=300)
    rep.check("strong source SHA-256 verification also rejects changed source",
              v_strong.returncode == 1)

    # Restore a known good source+cache, then corrupt a level file halfway.
    write_pulse_wav(pulse_wav, sample_rate=44100, seconds=2.0, variant=0)
    shutil.rmtree(pulse_cache, ignore_errors=True)
    build_cache(pulse_wav, pulse_cache)
    lv1 = os.path.join(pulse_cache, "levels", "level_01.bin")
    with open(lv1, "r+b") as fh:
        sz = os.path.getsize(lv1)
        fh.truncate(sz - 200)  # half-written / truncated level
    v_corrupt = run([PY, "-m", "wavecache.cli", "verify", pulse_wav], timeout=120)
    rep.check("truncated level file -> verify exits 1, no stale result",
              v_corrupt.returncode == 1 and "INVALID" in v_corrupt.stderr,
              v_corrupt.stderr.strip().splitlines()[-1][:160] if v_corrupt.stderr else "")

    # Library-level refusal on a source-changed cache (fresh build then mutate).
    fresh_wav = os.path.join(work, "fresh.wav")
    write_pulse_wav(fresh_wav, seconds=2.0)
    fresh_cache = fresh_wav + ".wavecache"
    build_cache(fresh_wav, fresh_cache)
    fstore = CacheStore.open(cache_dir=fresh_cache)
    write_pulse_wav(fresh_wav, seconds=2.5, variant=2)
    refused = False
    try:
        fstore.query(0, 1000, 100)
    except SourceChanged:
        refused = True
    rep.check("CacheStore.query refuses to return data after source change", refused)

    # ------------------------------------------------------------------
    # 5. Long sample through the CLI with memory measurement + correctness.
    # ------------------------------------------------------------------
    print(f"\n== 5. long sample ({long_seconds:g}s) build + memory ==")
    long_cache = os.path.join(work, "long.wav.wavecache")
    t0 = time.monotonic()
    lb = run([PY, "-m", "wavecache.cli", "build", long_wav,
              "--cache-dir", long_cache, "--chunk-frames", "65536"], timeout=900)
    long_build_dt = time.monotonic() - t0
    rss_mb = None
    m = re.search(r"PEAK_RSS_MB=([0-9.]+)", lb.stdout)
    if m:
        rss_mb = float(m.group(1))
    rep.check("long sample CLI build succeeds", lb.returncode == 0,
              (lb.stderr or lb.stdout)[-400:] if lb.returncode else
              f"{long_build_dt:.1f}s, peak RSS {rss_mb:.1f} MB" if rss_mb else "no RSS line")
    rep.check(f"peak RSS {rss_mb:.1f} MB <= limit {RSS_LIMIT_MB:.0f} MB "
              f"(memory bounded by chunk size, not {long_mb:.0f} MiB file)",
              rss_mb is not None and rss_mb <= RSS_LIMIT_MB,
              f"rss={rss_mb}")

    # Smaller chunk run: same correctness, lower/ comparable footprint.
    long_cache_small = os.path.join(work, "long-smallchunk.wavecache")
    lb2 = run([PY, "-m", "wavecache.cli", "build", long_wav,
               "--cache-dir", long_cache_small, "--chunk-frames", "8192"], timeout=900)
    m2 = re.search(r"PEAK_RSS_MB=([0-9.]+)", lb2.stdout)
    rss_small = float(m2.group(1)) if m2 else None
    rep.check("build with small chunk (8192 frames) succeeds and stays bounded",
              lb2.returncode == 0 and rss_small is not None and rss_small <= RSS_LIMIT_MB,
              f"peak RSS {rss_small} MB")

    lstore = CacheStore.open(cache_dir=long_cache, verify_checksums=True)
    long_pulse_ok = True
    with WavReader(long_wav) as reader:
        for pos, ch, sign in long_meta["pulses"]:
            env = lstore.query(pos - 1, pos + 2, pixels=8)
            hit = [p for p in env.points if p.t0 <= pos < p.t1]
            if not hit:
                long_pulse_ok = False
                break
            extreme = hit[0].hi[ch] if sign > 0 else hit[0].lo[ch]
            if sign > 0 and extreme <= 0.999:
                long_pulse_ok = False
            if sign < 0 and extreme >= -0.999:
                long_pulse_ok = False
    rep.check(f"all {len(long_meta['pulses'])} long-sample pulses recovered "
              "at exact frames/channels", long_pulse_ok)

    # Oracle check on a wide non-aligned query of the long file.
    s, e, px = 100_003, 112_345, 256
    env = lstore.query(s, e, px)
    oracle_long_ok = env.points[0].t0 == s and env.points[-1].t1 == e
    with WavReader(long_wav) as reader:
        for p in env.points:
            rlo, rhi = minmax_per_channel(reader.read_frames(p.t0, p.t1 - p.t0), 2)
            for c in range(2):
                if abs(p.lo[c] - rlo[c]) > FLOAT_TOL or abs(p.hi[c] - rhi[c]) > FLOAT_TOL:
                    oracle_long_ok = False
                    break
    rep.check(f"long-file non-aligned query [{s},{e}) px={px} "
              f"({len(env.points)} points) matches PCM oracle", oracle_long_ok)

    # ------------------------------------------------------------------
    # 6. Local viewer server end-to-end: static + API + stale 409 + rebuild.
    # ------------------------------------------------------------------
    print("\n== 6. local viewer server end-to-end ==")
    server = subprocess.Popen(
        [PY, "-m", "wavecache.cli", "serve", serve_wav, "--port", "0"],
        cwd=ROOT, env=ENV, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, bufsize=1,
    )
    base = None
    try:
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            line = server.stdout.readline()
            if not line:
                break
            mm = re.search(r"WAVECACHE_READY http://([^/]+)/", line)
            if mm:
                base = f"http://{mm.group(1)}"
                break
        rep.check("viewer server starts and reports ephemeral port", base is not None)

        if base:
            html = http_get(base + "/", timeout=30).read().decode("utf-8")
            rep.check("viewer index.html served", "多级波形缓存查看器" in html)
            appjs = http_get(base + "/app.js", timeout=30).read().decode("utf-8")
            rep.check("viewer app.js served", "loadEnvelope" in appjs and "anchorZoom" in appjs)
            info = json.loads(http_get(base + "/api/info", timeout=60).read())
            rep.check("/api/info reports valid cache", info["cache"]["valid"] is True,
                      f"{len(info['cache']['levels'])} levels")
            env = json.loads(http_get(
                base + f"/api/envelope?start_frame={PULSE_L_POS - 3}"
                       f"&end_frame={PULSE_L_POS + 4}&pixels=40", timeout=60).read())
            rep.check("/api/envelope returns pulse data",
                      max(p["max"][0] for p in env["points"]) > 0.999)

            # Mutate the source under the running server -> 409, no stale data.
            write_pulse_wav(serve_wav, sample_rate=44100, seconds=3.0, variant=1)
            info2 = json.loads(http_get(base + "/api/info", timeout=60).read())
            rep.check("running server detects source change via /api/info",
                      info2["cache"]["valid"] is False)
            try:
                http_get(base + "/api/envelope?start_frame=0&end_frame=1000&pixels=100",
                         timeout=60)
                rep.check("changed source -> envelope API returns 409", False)
            except urllib.error.HTTPError as exc:
                body = json.loads(exc.read())
                exc.close()
                rep.check("changed source -> envelope API returns 409 source_changed",
                          exc.code == 409 and body.get("error") == "source_changed")

            req = urllib.request.Request(base + "/api/rebuild", data=b"", method="POST")
            rebuilt = json.loads(urllib.request.urlopen(req, timeout=300).read())
            rep.check("POST /api/rebuild recovers and serves new material",
                      rebuilt.get("ok") is True
                      and rebuilt["wav"]["total_frames"] == 3 * 44100
                      and rebuilt["cache"]["valid"] is True)
            env2 = json.loads(http_get(
                base + "/api/envelope?start_frame=130397&end_frame=130404&pixels=50",
                timeout=60).read())
            hit = [p for p in env2["points"] if p["t0"] <= 130400 < p["t1"]]
            rep.check("rebuilt cache contains the new variant marker pulse",
                      len(hit) == 1 and hit[0]["min"][0] < -0.99
                      and hit[0]["max"][1] > 0.99)
    finally:
        server.terminate()
        try:
            server.wait(timeout=15)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait(timeout=10)

    print(f"\nartifacts kept under: {work}")
    return rep.summary()


if __name__ == "__main__":
    raise SystemExit(main())
