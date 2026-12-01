#!/usr/bin/env python3
"""Acceptance verification for the offline multi-level waveform tool.

Covers the five requirements of the task:

  1. chunked PCM WAV reading with per-channel time alignment;
  2. multi-level pyramid where far levels still keep 1-sample spikes and the
     partial tail bucket is emitted and exact;
  3. arbitrary (non-aligned) interval / scale queries with stable positioning
     across levels, plus the local HTTP/Canvas viewer API smoke;
  4. invalidation on source change (same-size in-place edit with restored
     mtime, append) and on half-written/corrupt caches;
  5. synthetic stereo pulse fixture, non-aligned intervals, and a ~4 minute
     longer sample with a measured peak-RSS memory bound.

Everything heavy is written under the system temp directory; the repository
stays clean. Run:

    python3 tests/verify_wavecache.py

Exit code 0 means every check passed.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

from wavecache import synth  # noqa: E402
from wavecache.cache import (  # noqa: E402
    CacheInvalid,
    LevelReader,
    build_cache,
    cache_dir_for,
    ensure_cache,
    validate_cache,
)
from wavecache.query import column_edges, query_peaks, query_raw_exact  # noqa: E402
from wavecache.wav import WavReader  # noqa: E402

MEM_LIMIT_BYTES = 160 * 1024 * 1024   # generous ceiling for the build subprocess
LONG_SECONDS = 240                    # ~4 min, 46 MiB stereo 16-bit @48k


class Report:
    def __init__(self) -> None:
        self.passed = 0
        self.failed = 0
        self.failures: list[tuple[str, str]] = []

    def section(self, title: str) -> None:
        print(f"\n{'='*72}\n{title}\n{'='*72}")

    def check(self, cond: bool, name: str, detail: str = "") -> bool:
        if cond:
            self.passed += 1
            print(f"  PASS  {name}")
        else:
            self.failed += 1
            self.failures.append((name, detail))
            print(f"  FAIL  {name}  -- {detail}")
        return bool(cond)


def run_cli(wav: Path, *args: str, extra_env: dict | None = None):
    env = dict(os.environ)
    env["PYTHONPATH"] = str(REPO_ROOT) + os.pathsep + env.get("PYTHONPATH", "")
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    if extra_env:
        env.update(extra_env)
    proc = subprocess.run(
        [sys.executable, "-m", "wavecache.cli", *args, str(wav)],
        cwd=str(REPO_ROOT), env=env, capture_output=True, text=True, timeout=180,
    )
    return proc


def main() -> int:
    rep = Report()
    work = Path(tempfile.mkdtemp(prefix="wavecache_verify_"))
    print(f"work directory: {work}")
    print(f"python: {sys.version.split()[0]}  platform: {sys.platform}")

    # ------------------------------------------------------------------ 1
    rep.section("1. 分块读取 PCM WAV 与声道时间对齐")
    fixture_path = work / "stereo_pulses.wav"
    fx = synth.pulse_fixture(fixture_path)
    rate, ch, frames = fx.rate, fx.channels, fx.frames
    rep.check(frames == 143217 and frames % 128 == 113,
              "夹具帧数为非整齐值 143217 (mod 128 = 113)", f"frames={frames}")

    with WavReader(fixture_path) as wav:
        info = wav.info
        rep.check((info.channels, info.sample_rate, info.sampwidth, info.frames)
                  == (2, 48000, 2, 143217), "WAV 头解析正确 (2ch/48k/16bit/143217)")

        full_raw = wav.read_raw_range(0, frames)
        truth = wav.decode(full_raw)
        rep.check(len(truth) == 2 and all(len(a) == frames for a in truth),
                  "整段解码得到两个等长声道数组（时间轴一致）")

        # Raw chunk reassembly is byte-identical for several chunk sizes.
        for chunk in (1, 7, 128, 2048, 100000):
            rebuilt = b"".join(wav.iter_raw_chunks(chunk))
            rep.check(rebuilt == full_raw,
                      f"原始分块重组与整段读取一致 (chunk_frames={chunk})")

        # Decoded chunks match the ground-truth per-channel samples slicewise.
        for chunk in (1, 3, 64, 2048):
            ok = True
            detail = ""
            for pos, arrays in wav.iter_decoded(chunk):
                n = len(arrays[0])
                for c in range(ch):
                    got = list(arrays[c])
                    want = list(truth[c][pos:pos + n])
                    if got != want:
                        ok = False
                        detail = f"chunk={chunk} pos={pos} ch={c}"
                        break
                if not ok:
                    break
            rep.check(ok, f"分块解码样本与真值逐点一致 (chunk_frames={chunk})", detail)

        # The known pulses are actually where the spec says (alignment anchor).
        for c, pulses in fx.pulses.items():
            for p in pulses:
                rep.check(truth[c][p.frame] == p.amplitude,
                          f"脉冲锚点 ch{c} frame {p.frame} == {p.amplitude}",
                          f"got {truth[c][p.frame]}")

    # ------------------------------------------------------------------ 2
    rep.section("2. 多级缓存：逐桶精确性 + 尾部不丢")
    t0 = time.monotonic()
    result = build_cache(fixture_path, chunk_frames=2048, base_bucket=128)
    build_sec = time.monotonic() - t0
    cd = result.cache_dir
    manifest = result.manifest
    levels = manifest["levels"]
    rep.check(len(levels) == 12, f"生成 12 个层级 (实际 {len(levels)})",
              f"elapsed={build_sec:.2f}s")
    rep.check(not list(work.glob(".*.building-*")) and not list(work.glob("*.old-*")),
              "构建成功后无 staging/backup 残留（原子切换）")
    rep.check(validate_cache(fixture_path, cd) is not None,
              "validate_cache 对新缓存返回 OK")

    total_records = 0
    for lm in levels:
        span = int(lm["span"])
        nb = int(lm["buckets"])
        expect_nb = (frames + span - 1) // span
        with LevelReader(cd, lm) as lr:
            vals = lr.read_buckets(0, nb)
        rep.check(nb == expect_nb,
                  f"L{lm['index']:02d} span={span} 桶数 {nb} == ceil(F/span)={expect_nb}")
        bad = None
        for b in range(nb):
            lo_f = b * span
            hi_f = min(frames, (b + 1) * span)
            for c in range(ch):
                seg = truth[c][lo_f:hi_f]
                emin, emax = min(seg), max(seg)
                idx = (b * ch + c) * 2
                got_min, got_max = vals[idx], vals[idx + 1]
                total_records += 1
                if (got_min, got_max) != (emin, emax):
                    bad = f"L{lm['index']} b{b} ch{c}: cache=({got_min},{got_max}) oracle=({emin},{emax})"
                    break
            if bad:
                break
        rep.check(bad is None,
                  f"L{lm['index']:02d} 全部 {nb} 桶 × {ch} 声道 min/max 与源样本精确一致",
                  bad or "")
    print(f"  共核对桶记录 {total_records} 条")

    # Explicit tail checks on the finest level.
    with LevelReader(cd, levels[0]) as lr:
        l0 = lr.read_buckets(0, levels[0]["buckets"])
    tail_b = 1118  # ceil(143217/128)-1 ; covers frames [143104,143217), 113 frames
    tail_idx = (tail_b * ch + 0) * 2
    rep.check((l0[tail_idx], l0[tail_idx + 1]) == (0, 0)
              and (l0[tail_idx + 2], l0[tail_idx + 3]) == (0, 0),
              "最后一个不足一组的尾桶 (113 帧) 已写入且内容正确（静音）")
    q2_b = 143100 // 128
    q2_idx = (q2_b * ch + 1) * 2
    rep.check((l0[q2_idx], l0[q2_idx + 1]) == (0, 15000),
              "尾区脉冲 ch1@143100 (+15000) 位于正确桶且未被尾截断丢失 "
              f"(bucket {q2_b} record=({l0[q2_idx]},{l0[q2_idx+1]}))")

    # -------------------------------------------------------------- 3 + 4
    rep.section("3. 远看保留短尖峰（跨级聚合不削峰）")
    top = levels[-1]
    with LevelReader(cd, top) as lr:
        top_vals = lr.read_buckets(0, top["buckets"])
    # Top level has a single bucket covering the whole file.
    rep.check((top_vals[0], top_vals[1]) == (-24000, 30000),
              "顶层整文件桶 ch0: min=-24000 (P1) max=+30000 (P0)，1 样本尖峰完整保留")
    rep.check((top_vals[2], top_vals[3]) == (-26000, 22000),
              "顶层整文件桶 ch1: min=-26000 (Q0) max=+22000 (Q1)，声道独立对齐")

    l10 = levels[10]  # span 131072, 2 buckets
    with LevelReader(cd, l10) as lr:
        v10 = lr.read_buckets(0, l10["buckets"])
    # bucket 1 starts at frame 131072: ch0 P2=140000 +18000 ; ch1 Q2=143100 +15000
    b1_base = 1 * ch * 2
    rep.check((v10[b1_base + 0], v10[b1_base + 1]) == (0, 18000),
              "L10 后段桶 ch0 保留尾部脉冲 +18000")
    rep.check((v10[b1_base + 2], v10[b1_base + 3]) == (0, 15000),
              "L10 后段桶 ch1 保留尾部脉冲 +15000")

    rep.section("4. 任意非整齐区间 / 倍率查询与跨级定位稳定性")
    S, E = 333, 140777  # deliberately off every bucket grid
    with WavReader(fixture_path) as wav:
        # (a) One query per pyramid scale around each level span.
        for g_target in (128, 512, 2048, 8192, 32768):
            C = max(8, round((E - S) / g_target))
            q = query_peaks(wav, manifest, S, E, columns=C, cache_dir=cd)
            edges = column_edges(S, E, q.columns)

            def peak_column_center(target_amp: int, channel: int, sign: int):
                arr = q.max_i[channel] if sign > 0 else q.min_i[channel]
                hits = [i for i, v in enumerate(arr) if v == target_amp]
                if not hits:
                    return None, hits
                i = hits[0]
                return (edges[i] + edges[i + 1]) // 2, hits

            tol = q.span + (E - S) / q.columns + 4
            center0, hits0 = peak_column_center(30000, 0, +1)
            rep.check(center0 is not None and abs(center0 - 1000) <= tol,
                      f"尺度 g≈{g_target} (实际 L{q.level}/span={q.span}) "
                      f"ch0 最强尖峰 P0@1000 定位在 {center0} (容差 {tol:.0f} 帧)",
                      f"hits={hits0[:5]}")
            if center0 is not None:
                rep.check(abs(center0 - 50000) > 10000,
                          f"同尺度下未跳到邻区特征 P1@50000 (定位中心 {center0})")
            center1, hits1 = peak_column_center(-26000, 1, -1)
            rep.check(center1 is not None and abs(center1 - 2500) <= tol,
                      f"尺度 g≈{g_target} ch1 尖峰 Q0@2500 定位在 {center1}",
                      f"hits={hits1[:5]}")

        # (b) Same interval, very different output widths -> level switches,
        #     absolute positioning must stay put.
        for C in (64, 256, 1500, 4096):
            q = query_peaks(wav, manifest, S, E, columns=C, cache_dir=cd)
            edges = column_edges(S, E, q.columns)
            arr = q.max_i[0]
            hits = [i for i, v in enumerate(arr) if v == 30000]
            ok = False
            located = None
            for i in hits:
                center = (edges[i] + edges[i + 1]) // 2
                tol = (q.span or 0) + (E - S) / q.columns + 4
                if abs(center - 1000) <= tol:
                    ok = True
                    located = center
                    break
            rep.check(ok,
                      f"不同倍率 columns={C} -> mode={q.mode}/L{q.level} "
                      f"P0 仍定位在 P0 所在区域 (center={located})",
                      f"hits={hits[:5]}")

        # (c) Tail window via the raw exact path.
        qtail = query_peaks(wav, manifest, frames - 200, frames, columns=50,
                            cache_dir=cd)
        rep.check(qtail.mode == "raw" and qtail.columns == 50,
                  f"深缩放尾区间自动走原始采样路径 (mode={qtail.mode})")
        rep.check(max(qtail.max_i[1]) == 15000 and max(qtail.min_i[1]) == 0,
                  "尾区间 [F-200,F) ch1 精确查到 Q2=+15000")
        rep.check(max(qtail.max_i[0]) == 0 and min(qtail.min_i[0]) == 0,
                  "尾区间 ch0 确为静音（未串入 ch0@140000 脉冲）")

        # (d) Cache path on a tail window still carries the tail spike.
        qtailc = query_peaks(wav, manifest, 142000, frames, columns=4, cache_dir=cd)
        rep.check(qtailc.mode == "cache" and max(qtailc.max_i[1]) == 15000,
                  f"尾区间缓存查询 (L{qtailc.level}/span={qtailc.span}) 保留 Q2 尖峰")

        # (e) Streaming exact oracle matches a naive per-column computation.
        C = 377
        qex = query_raw_exact(wav, S, E, C)
        edges = column_edges(S, E, C)
        oracle_ok = True
        for i in range(C):
            a, b = edges[i], edges[i + 1]
            for c in range(ch):
                seg = truth[c][a:b]
                if qex.min_i[c][i] != min(seg) or qex.max_i[c][i] != max(seg):
                    oracle_ok = False
                    break
            if not oracle_ok:
                break
        rep.check(oracle_ok, "流式精确查询与朴素逐列真值完全一致（非整齐区间 377 列）")

    # ------------------------------------------------------------------ 5
    rep.section("5. 失效识别：源改动 / 半写缓存 / 原子性")
    # (a) In-place same-size edit, mtime restored: SHA-256 must catch it.
    with WavReader(fixture_path) as wav:
        info = wav.info
    st = os.stat(fixture_path)
    p0_file_off = info.data_offset + (1000 * info.channels + 0) * info.sampwidth
    with open(fixture_path, "r+b") as f:
        f.seek(p0_file_off)
        b = f.read(1)
        f.seek(p0_file_off)
        f.write(bytes([b[0] + 1]))  # 30000 (0x7530) -> 30001 (0x7531)
    os.utime(fixture_path, ns=(st.st_atime_ns, st.st_mtime_ns))  # hide mtime change
    stale_detected = False
    reason = ""
    try:
        validate_cache(fixture_path, cd)
    except CacheInvalid as exc:
        stale_detected = "SHA-256" in str(exc) or "changed" in str(exc)
        reason = str(exc)
    rep.check(stale_detected, "同源大小/mtime 的内容改动被 SHA-256 识别为失效", reason)

    # ensure_cache rebuilds a fresh cache instead of serving old results.
    manifest2, rebuilt, why = ensure_cache(fixture_path, cd)
    rep.check(rebuilt and why is not None, f"ensure_cache 自动重建失效缓存 (原因: {why[:60]})")
    rep.check(validate_cache(fixture_path, cd) is not None, "重建后缓存校验通过")
    with LevelReader(cd, manifest2["levels"][0]) as lr:
        v = lr.read_buckets(7, 8)  # bucket containing frame 1000
    rep.check(v[1] == 30001, "重建后的缓存反映源文件新值 P0=30001（不返回旧结果 30000）",
              f"got max={v[1]}")

    # (b) Append-only change -> size check.
    append_wav = work / "append.wav"
    shutil.copy(fixture_path, append_wav)
    append_cd = work / "append.wav.wavecache"
    build_cache(append_wav, append_cd, chunk_frames=4096)
    with open(append_wav, "ab") as f:
        f.write(b"\x00" * 64)
    try:
        validate_cache(append_wav, append_cd)
        rep.check(False, "追加字节后缓存应判失效")
    except CacheInvalid as exc:
        rep.check("size" in str(exc).lower(),
                  f"追加改动被大小校验识别: {str(exc)[:80]}")

    # (c) Half-written / corrupt cache variants.
    base_bad = work / "corrupt_base"
    shutil.copytree(cd, base_bad)  # current cd matches mutated fixture

    def expect_invalid(name: str, mutator, expect_text: str = ""):
        bad = work / name
        if bad.exists():
            shutil.rmtree(bad)
        shutil.copytree(base_bad, bad)
        mutator(bad)
        try:
            validate_cache(fixture_path, bad)
            rep.check(False, f"{name}: 应判定为失效")
        except CacheInvalid as exc:
            ok = (not expect_text) or (expect_text in str(exc))
            rep.check(ok, f"{name}: 识别为半写/损坏缓存 ({str(exc)[:90]})")

    def truncate_level(bad: Path):
        p = bad / "level_00.bin"
        with open(p, "r+b") as f:
            f.truncate(p.stat().st_size - 100)

    def garbage_manifest(bad: Path):
        (bad / "manifest.json").write_text("{ this is not json", encoding="utf-8")

    def truncate_manifest(bad: Path):
        p = bad / "manifest.json"
        p.write_bytes(p.read_bytes()[: max(10, p.stat().st_size // 3)])

    def missing_level(bad: Path):
        (bad / "level_03.bin").unlink()

    def bitrot_level(bad: Path):
        p = bad / "level_02.bin"
        with open(p, "r+b") as f:
            f.seek(100)
            f.write(bytes([f.read(1)[0] ^ 0xFF]))

    expect_invalid("bad_truncated_level", truncate_level)
    expect_invalid("bad_garbage_manifest", garbage_manifest)
    expect_invalid("bad_truncated_manifest", truncate_manifest)
    expect_invalid("bad_missing_level", missing_level)
    expect_invalid("bad_bitrot_level", bitrot_level)

    # (d) CLI surface: info exits 2 on invalid cache; query JSON works.
    proc = run_cli(fixture_path, "info", "--cache-dir", str(work / "bad_missing_level"))
    rep.check(proc.returncode == 2 and "INVALID" in proc.stderr,
              "`wavecache info` 对失效缓存以退出码 2 报错且不输出旧结果",
              proc.stderr[:120])
    proc = run_cli(fixture_path, "query", "--start", "0.05", "--end", "1.2",
                   "--columns", "256", "--cache-dir", str(cd))
    try:
        qjson = json.loads(proc.stdout)
        cli_ok = proc.returncode == 0 and qjson.get("ok") and \
            qjson["query"]["columns"] == 256 and len(qjson["channels"][0]["min"]) == 256
    except json.JSONDecodeError:
        cli_ok = False
        qjson = {}
    rep.check(cli_ok, "`wavecache query` 输出合法 JSON 且列数正确",
              (proc.stderr or proc.stdout)[:200])

    # ------------------------------------------------------------- viewer API
    rep.section("6. 本地查看方式：HTTP API + Canvas 静态资源冒烟")
    from wavecache.server import create_server

    httpd, state = create_server(str(fixture_path), host="127.0.0.1", port=0,
                                 cache_dir=str(cd))
    srv_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    srv_thread.start()
    port = httpd.server_address[1]
    base = f"http://127.0.0.1:{port}"
    try:
        with urllib.request.urlopen(base + "/api/info", timeout=15) as r:
            info_json = json.loads(r.read())
        rep.check(info_json["ok"] and info_json["wav"]["channels"] == 2
                  and len(info_json["cache"]["levels"]) >= 10,
                  "GET /api/info 返回音频与层级元数据")

        with urllib.request.urlopen(
                base + "/api/peaks?start=0.1&end=2.5&width=300", timeout=15) as r:
            pk = json.loads(r.read())
        rep.check(pk["ok"] and pk["query"]["columns"] == 300
                  and len(pk["channels"]) == 2
                  and len(pk["channels"][0]["max"]) == 300,
                  "GET /api/peaks 任意区间/宽度返回双声道 300 列")

        with urllib.request.urlopen(
                base + "/api/peaks?start=0.02&end=0.05&width=200", timeout=15) as r:
            pk_deep = json.loads(r.read())
        rep.check(pk_deep["query"]["mode"] == "raw",
                  "深缩放请求自动切换到原始采样精确路径", str(pk_deep["query"]))

        for route, marker in (("/", "canvas"), ("/app.js", "WaveCache"),
                              ("/styles.css", "wave") ):
            with urllib.request.urlopen(base + route, timeout=15) as r:
                body = r.read().decode("utf-8", "replace")
                ctype = r.headers.get("Content-Type", "")
            rep.check(r.status == 200 and marker in body and len(body) > 200,
                      f"静态资源 {route} 可访问 ({ctype}, {len(body)} bytes)")

        try:
            urllib.request.urlopen(base + "/api/peaks?start=9&end=10", timeout=15)
            rep.check(False, "越界区间应返回 400")
        except urllib.error.HTTPError as e:
            rep.check(e.code == 400, "非法区间返回 HTTP 400 而非错误旧数据")
    finally:
        httpd.shutdown()
        httpd.server_close()
        state.close()

    # ------------------------------------------------------------- long file
    rep.section("7. 较长样本（240s 立体声）功能与内存约束")
    long_wav = work / "long_stereo_240s.wav"
    t0 = time.monotonic()
    fxL = synth.long_pulse_fixture(long_wav, seconds=LONG_SECONDS)
    gen_sec = time.monotonic() - t0
    rep.check(long_wav.stat().st_size > 40 * 1024 * 1024,
              f"长样本已生成: {long_wav.stat().st_size/1024/1024:.1f} MiB "
              f"({gen_sec:.1f}s, {fxL.frames} frames)")

    driver = work / "mem_build_driver.py"
    driver.write_text(
        "import json, resource, sys, time\n"
        f"sys.path.insert(0, {str(REPO_ROOT)!r})\n"
        "from wavecache.cache import build_cache\n"
        "wav_path, out_json, chunk = sys.argv[1], sys.argv[2], int(sys.argv[3])\n"
        "t0 = time.monotonic()\n"
        "r = build_cache(wav_path, chunk_frames=chunk, base_bucket=128)\n"
        "dt = time.monotonic() - t0\n"
        "rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss\n"
        "payload = {'maxrss_bytes': rss, 'elapsed': dt,\n"
        "           'cache_bytes': sum(int(l['size']) for l in r.manifest['levels']),\n"
        "           'levels': len(r.manifest['levels'])}\n"
        "open(out_json, 'w').write(json.dumps(payload))\n",
        encoding="utf-8",
    )
    mem_json = work / "mem_result_4096.json"
    t0 = time.monotonic()
    proc = subprocess.run(
        [sys.executable, str(driver), str(long_wav), str(mem_json), "4096"],
        capture_output=True, text=True, timeout=600,
        env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
    )
    long_build_wall = time.monotonic() - t0
    if proc.returncode != 0:
        rep.check(False, "长样本构建子进程成功", proc.stderr[-800:])
        mem = {"maxrss_bytes": -1, "elapsed": -1, "cache_bytes": -1, "levels": 0}
    else:
        mem = json.loads(mem_json.read_text())
        rep.check(True, f"长样本构建完成: {mem['levels']} 级, "
                        f"缓存 {mem['cache_bytes']/1024:.1f} KiB, "
                        f"构建耗时 {mem['elapsed']:.1f}s (wall {long_build_wall:.1f}s)")
        rss_mib = mem["maxrss_bytes"] / 1024 / 1024
        rep.check(mem["maxrss_bytes"] < MEM_LIMIT_BYTES,
                  f"构建子进程峰值 RSS = {rss_mib:.1f} MiB < "
                  f"{MEM_LIMIT_BYTES/1024/1024:.0f} MiB 上限（内存不随整文件加载）")
        ratio = mem["cache_bytes"] / long_wav.stat().st_size
        rep.check(mem["cache_bytes"] < long_wav.stat().st_size * 0.10,
                  f"缓存体积 {mem['cache_bytes']/1024/1024:.2f} MiB 约为源文件 "
                  f"{long_wav.stat().st_size/1024/1024:.1f} MiB 的 {ratio:.1%} "
                  f"(多级 min/max 金字塔，预期 ~1/16)")

    # Smaller chunk size should stay within the same bounded-memory regime.
    mem_json2 = work / "mem_result_1024.json"
    proc2 = subprocess.run(
        [sys.executable, str(driver), str(long_wav), str(mem_json2), "1024"],
        capture_output=True, text=True, timeout=600,
        env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
    )
    if proc2.returncode == 0:
        mem2 = json.loads(mem_json2.read_text())
        rep.check(mem2["maxrss_bytes"] < MEM_LIMIT_BYTES,
                  f"chunk=1024 时峰值 RSS = {mem2['maxrss_bytes']/1024/1024:.1f} MiB "
                  f"仍在上限内（内存由分块大小主导）")
    else:
        rep.check(False, "chunk=1024 构建成功", proc2.stderr[-400:])

    # Functional spot checks on the long cache built by the driver (default dir).
    long_cd = cache_dir_for(long_wav)
    try:
        validate_cache(long_wav, long_cd)
        with WavReader(long_wav) as wavL:
            qtail = query_peaks(wavL, validate_cache(long_wav, long_cd),
                                fxL.frames - 2000, fxL.frames, columns=200,
                                cache_dir=long_cd)
            rep.check(qtail.mode == "raw" and max(qtail.max_i[0]) == 29000
                      and min(qtail.min_i[1]) == -28000,
                      "长样本尾部脉冲在尾区间查询中精确命中 (ch0 +29000, ch1 -28000)",
                      f"mode={qtail.mode} ch0max={max(qtail.max_i[0])} "
                      f"ch1min={min(qtail.min_i[1])}")

            t0 = time.monotonic()
            qall = query_peaks(wavL, validate_cache(long_wav, long_cd),
                               0, fxL.frames, columns=1600, cache_dir=long_cd)
            qall_sec = time.monotonic() - t0
            rep.check(qall.mode == "cache" and qall.columns == 1600
                      and max(qall.max_i[0]) == 32000
                      and min(qall.min_i[1]) == -30000,
                      f"长样本全览 1600 列走 L{qall.level} 缓存且保留最强尖峰 "
                      f"(ch0 max={max(qall.max_i[0])}, ch1 min={min(qall.min_i[1])}, "
                      f"查询 {qall_sec*1000:.0f} ms)")
            rep.check(qall_sec < 2.0, f"全览查询耗时 {qall_sec*1000:.0f} ms < 2000 ms")

            qodd = query_peaks(wavL, validate_cache(long_wav, long_cd),
                               1_234_567, 8_765_432, columns=999, cache_dir=long_cd)
            rep.check(qodd.columns == 999 and qodd.mode in ("cache", "raw")
                      and all(-32768 <= v <= 32767 for col in qodd.max_i for v in col),
                      "长样本非整齐区间 [1234567, 8765432) / 999 列查询正常且数值在 PCM 域")
    except CacheInvalid as exc:
        rep.check(False, "长样本缓存校验/查询", str(exc))

    # JS syntax check when node happens to be available (not a hard dependency).
    node = shutil.which("node")
    if node:
        js = subprocess.run([node, "--check", str(REPO_ROOT / "wavecache/web/app.js")],
                             capture_output=True, text=True)
        rep.check(js.returncode == 0, "viewer app.js 通过 node --check 语法检查",
                  js.stderr[:200])
    else:
        print("  INFO  node 不可用，跳过 app.js 语法检查")

    # ---------------------------------------------------------------- summary
    print(f"\n{'='*72}\nSUMMARY: {rep.passed} passed, {rep.failed} failed\n"
          f"workdir: {work}\n{'='*72}")
    if rep.failed:
        print("Failures:")
        for name, detail in rep.failures:
            print(f"  - {name}: {detail}")
        return 1
    print("ALL ACCEPTANCE CHECKS PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
