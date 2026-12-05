#!/usr/bin/env python3
"""pcmcache 自检与演示：自生成短素材，做逐值比对、跨块读、坏块演练。

生成的素材（块长 BLOCK=128 帧，总 N=1177 帧 = 9*128 + 25）包含四段：

    [0, 400)   极值交替：32767 / -32768 逐帧交替（高变化，应走 RAW）
    [400, 700) 恒定静音：全 0（Rice 应极度压缩）
    [700, 1120) 缓慢变化：斜率 4 的线性斜坡（差分恒为 4）
    [1120, 1177) 不足一块的尾巴：恒定 5000，末块仅 25 帧

立体声素材的左声道用同一模式；右声道 [0,700) 为反相极值交替、
[700,1177) 为恒定 3333，用来验证左右声道独立编码、互不牵连。

检查内容：
  1. CLI 编码 + CLI/库整段解码，与生成素材逐采样相同（并比对 WAV data 字节）；
  2. 8 个半开区间（含跨块边界、块尾跨到短尾块、整末块）的逐值比对，
     以及 CLI JSON 报告里的首/末采样与涉及块；
  3. 压缩效果：块模式符合预期、平滑块段体积显著小于 PCM、整缓存小于原 PCM；
  4. 人为翻转单块一个字节后：--verify 定位块号与原采样范围（退出码 2）、
     命中坏块的区间导出被拒绝（退出码 2、无输出文件）、跨坏块区间同样拒绝、
     更早/更晚的好块区间仍逐值正确导出。

用法:
    python3 selftest.py [工作目录]
不传工作目录时使用 $TMPDIR 下的临时目录并打印路径。全部通过退出码 0。
"""

from __future__ import annotations

import json
import shutil
import struct
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))

from pcmcache.api import verify_cache  # noqa: E402
from pcmcache.container import BlockCorrupt, CacheReader  # noqa: E402
from pcmcache.wav import read_wav  # noqa: E402

BLOCK = 128
RATE = 44100

N_EXT = 400       # 极值交替段
N_CONST = 300     # 恒定静音段
N_SLOW = 420      # 缓慢斜坡段
N_TAIL = 57       # 不足一块的尾巴段
N = N_EXT + N_CONST + N_SLOW + N_TAIL  # 1177；末块 1177 - 9*128 = 25 帧

EXT_END = N_EXT               # 400
CONST_END = N_EXT + N_CONST   # 700
SLOW_END = CONST_END + N_SLOW # 1120


def mono_sample(g: int) -> int:
    if g < EXT_END:
        return 32767 if (g & 1) == 0 else -32768
    if g < CONST_END:
        return 0
    if g < SLOW_END:
        return (g - CONST_END) * 4 - 600  # -600 起，每帧 +4
    return 5000                            # 尾巴：非零恒定


def right_sample(g: int) -> int:
    if g < CONST_END:
        return -32768 if (g & 1) == 0 else 32767  # 反相极值交替
    return 3333


class CheckBook:
    def __init__(self) -> None:
        self.checks: list[dict] = []
        self.failures: list[tuple[str, str]] = []

    def check(self, name: str, ok: bool, detail: str = "") -> bool:
        ok = bool(ok)
        self.checks.append({"name": name, "ok": ok, "detail": detail})
        print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  -- {detail}" if detail else ""))
        if not ok:
            self.failures.append((name, detail))
        return ok


def run_cli(script: str, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(ROOT / script), *[str(a) for a in args]],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )


def write_source_wav(path: Path, channels: int, ch_samples: list[list[int]]) -> None:
    with wave.open(str(path), "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(RATE)
        if channels == 1:
            payload = struct.pack("<%dh" % N, *ch_samples[0])
        else:
            interleaved = [v for g in range(N) for v in (ch_samples[0][g], ch_samples[1][g])]
            payload = struct.pack("<%dh" % (2 * N), *interleaved)
        w.writeframes(payload)


def wav_data_bytes(path: Path) -> bytes:
    with wave.open(str(path), "rb") as w:
        return w.readframes(w.getnframes())


def compare_channels(got: list[list[int]], want: list[list[int]]) -> tuple[bool, str]:
    if len(got) != len(want):
        return False, f"声道数 {len(got)} != {len(want)}"
    for c, (g, w) in enumerate(zip(got, want)):
        if len(g) != len(w):
            return False, f"ch{c} 帧数 {len(g)} != 期望 {len(w)}"
        for i, (a, b) in enumerate(zip(g, w)):
            if a != b:
                return False, f"ch{c} 帧{i}: 还原 {a} != 原素材 {b}"
    return True, ""


# 跨块/对齐关键区间（半开）
RANGES = [
    (0, 1, "首帧"),
    (N - 1, N, "末帧"),
    (120, 136, "跨块0/1边界128（极值段）"),
    (500, 560, "跨块3/4边界512（恒定段）"),
    (1140, 1165, "从块尾跨到短尾块边界1152"),
    (384, 512, "恰好等于整块#3"),
    (1152, N, "恰好等于短末块#9（25帧）"),
    (700, 768, "跨素材段界700且止于块界768"),
]


def flip_block_byte(cache_path: Path, block_index: int, byte_in_payload: int = 7) -> None:
    """在块记录 payload 起始后第 byte_in_payload 字节处翻转一位。

    记录布局：u32 body_len 前缀 + body( u32 index, u32 start, u32 count,
    u32 payload_len, payload..., u32 crc )，故 payload 文件偏移 =
    记录偏移 + 4(长度前缀) + 16(四个头部 u32)。
    """
    with CacheReader(str(cache_path)) as reader:
        info = reader.blocks[block_index]
        payload_off = info.offset + 4 + 16
    target = payload_off + byte_in_payload
    with open(cache_path, "r+b") as f:
        f.seek(target)
        old = f.read(1)[0]
        f.seek(target)
        f.write(bytes([old ^ 0xFF]))


def test_material(
    book: CheckBook,
    label: str,
    wav_path: Path,
    want: list[list[int]],
    workdir: Path,
    bad_block: int,
    mode_expect: dict[int, list[str]],
) -> None:
    print(f"\n===== {label}（{len(want)} 声道, {N} 帧）=====")
    cache = workdir / f"{label}.pcmc"

    # --- 1. CLI 编码 ---
    r = run_cli("pcm_pack.py", wav_path, cache, "--block-frames", BLOCK, "--json")
    book.check(f"{label} pcm_pack 退出码 0", r.returncode == 0, (r.stderr or r.stdout).strip()[:300])
    stats = json.loads(r.stdout)
    book.check(
        f"{label} 头部记录采样率/声道/总帧数/块长",
        stats["sample_rate"] == RATE and stats["channels"] == len(want)
        and stats["total_frames"] == N and stats["block_frames"] == BLOCK
        and stats["block_count"] == (N + BLOCK - 1) // BLOCK,
        json.dumps({k: stats[k] for k in ("sample_rate", "channels", "total_frames", "block_frames", "block_count")}, ensure_ascii=False),
    )

    # --- 2. CLI 整段解码 + 逐值 + WAV data 字节 ---
    rt_wav = workdir / f"{label}.roundtrip.wav"
    r = run_cli("pcm_unpack.py", cache, rt_wav, "--json")
    book.check(f"{label} pcm_unpack 整段退出码 0", r.returncode == 0, (r.stderr or r.stdout).strip()[:300])
    rep = json.loads(r.stdout)
    book.check(
        f"{label} 整段报告区间/首末采样对齐",
        rep["start_frame"] == 0 and rep["end_frame"] == N and rep["frame_count"] == N
        and rep["first_sample"] == [ch[0] for ch in want]
        and rep["last_sample"] == [ch[-1] for ch in want],
        f"first={rep['first_sample']} last={rep['last_sample']}",
    )
    rt_data = read_wav(str(rt_wav))
    ok, detail = compare_channels(rt_data.frames, want)
    book.check(f"{label} 整段往返逐采样相同（CLI 输出 WAV）", ok, detail)
    src_bytes = wav_data_bytes(wav_path)
    rt_bytes = wav_data_bytes(rt_wav)
    book.check(f"{label} 往返 WAV data 字节与源文件完全一致", src_bytes == rt_bytes,
               f"{len(src_bytes)} vs {len(rt_bytes)} bytes")

    # 库 API 整段再比一次
    with CacheReader(str(cache)) as reader:
        full = reader.decode_range(0, N)
    ok, detail = compare_channels(full.frames, want)
    book.check(f"{label} 库 decode_range(0,N) 逐值相同", ok, detail)

    # --- 3. 块模式与压缩效果 ---
    report = verify_cache(str(cache))
    book.check(f"{label} 好缓存全部块 CRC 通过", report.ok,
               "; ".join(f"#{b.index}:{b.reason}" for b in report.blocks if not b.ok))
    print(f"  体积: 原始PCM={N * len(want) * 2}B  缓存={cache.stat().st_size}B  "
          f"比={cache.stat().st_size / (N * len(want) * 2):.3f}")
    print("  块明细:")
    for b in report.blocks:
        print(f"    #{b.index:<2} [{b.start},{b.start + b.count}) {b.count:>3}帧 "
              f"payload={b.payload_bytes:>5}B modes={b.modes} segs={b.segment_bytes}")

    raw_total = N * len(want) * 2
    book.check(f"{label} 缓存文件小于直接 PCM", cache.stat().st_size < raw_total,
               f"{cache.stat().st_size} < {raw_total}")

    for bi, expected_modes in mode_expect.items():
        b = report.blocks[bi]
        book.check(
            f"{label} 块#{bi} 编码模式符合预期 {expected_modes}",
            b.ok and b.modes == expected_modes,
            f"实际 {b.modes} / 段字节 {b.segment_bytes}",
        )

    if label == "mono":
        # 纯平滑块 #4 恒定、#6/#7 缓坡、#9 短尾恒定：聚合压缩应非常明显
        smooth_idx = [4, 6, 7, 9]
        seg_sum = sum(report.blocks[i].segment_bytes[0] for i in smooth_idx)
        raw_sum = sum(report.blocks[i].count * 2 for i in smooth_idx)
        book.check(
            "mono 平滑/静音块聚合体积 < 原始 PCM 的 40%（可见压缩）",
            seg_sum < raw_sum * 0.4,
            f"Rice 段合计 {seg_sum}B vs 原始 {raw_sum}B = {seg_sum / raw_sum:.3f}",
        )
        b4 = report.blocks[4]
        book.check("mono 静音块#4 单块压缩 >8 倍", b4.segment_bytes[0] * 8 < b4.count * 2,
                   f"{b4.segment_bytes[0]}B vs {b4.count * 2}B")

    # --- 4. 半开区间随机读 + CLI 导出 + 首末报告 ---
    for s, e, desc in RANGES:
        with CacheReader(str(cache)) as reader:
            rr = reader.decode_range(s, e)
        ok, detail = compare_channels(rr.frames, [ch[s:e] for ch in want])
        book.check(f"{label} 区间 [{s},{e}) {desc} 库读取逐值一致", ok, detail)

        out_wav = workdir / f"{label}.range_{s}_{e}.wav"
        r = run_cli("pcm_unpack.py", cache, out_wav, "--start", s, "--end", e, "--json")
        book.check(f"{label} CLI 区间 [{s},{e}) 退出码 0", r.returncode == 0, (r.stderr or r.stdout).strip()[:200])
        try:
            j = json.loads(r.stdout)
        except json.JSONDecodeError:
            book.check(f"{label} CLI 区间 [{s},{e}) JSON 报告", False, r.stdout[:200] + r.stderr[:200])
            continue
        expect_first = [ch[s] for ch in want]
        expect_last = [ch[e - 1] for ch in want]
        book.check(
            f"{label} 区间 [{s},{e}) 报告首末采样与原素材对齐",
            j["first_sample"] == expect_first and j["last_sample"] == expect_last
            and j["frame_count"] == e - s and j["start_frame"] == s and j["end_frame"] == e,
            f"first={j['first_sample']} last={j['last_sample']}",
        )
        rw = read_wav(str(out_wav))
        ok, detail = compare_channels(rw.frames, [ch[s:e] for ch in want])
        book.check(f"{label} 区间 [{s},{e}) 导出 WAV 逐值一致", ok, detail)

    # 关键对齐区间：块尾 #8 跨到短尾块 #9
    key_s, key_e = 1140, 1165
    r = run_cli("pcm_unpack.py", cache, workdir / f"{label}.key_tail.wav",
                "--start", key_s, "--end", key_e, "--json")
    j = json.loads(r.stdout)
    touched_idx = [b["index"] for b in j["touched_blocks"]]
    book.check(f"{label} 关键跨尾区间只触碰块 #8/#9 且顺序正确", touched_idx == [8, 9],
               f"touched={touched_idx}")
    book.check(f"{label} 关键区间首末采样 = 原素材帧 {key_s}/{key_e - 1}",
               j["first_sample"] == [ch[key_s] for ch in want]
               and j["last_sample"] == [ch[key_e - 1] for ch in want],
               f"first={j['first_sample']} last={j['last_sample']}")

    # --- 5. 人为改动单块 ---
    print(f"\n  -- 损坏演练：翻转 {label}.bad.pcmc 块 #{bad_block} 的一个字节 --")
    bad_cache = workdir / f"{label}.bad.pcmc"
    shutil.copyfile(cache, bad_cache)
    with CacheReader(str(cache)) as reader:
        info = reader.blocks[bad_block]
    flip_block_byte(bad_cache, bad_block)

    # 5a. verify CLI 定位
    r = run_cli("pcm_unpack.py", bad_cache, "--verify", "--json")
    book.check(f"{label} 坏缓存 verify 退出码 2", r.returncode == 2, f"rc={r.returncode}")
    try:
        vj = json.loads(r.stdout)
    except json.JSONDecodeError:
        vj = None
        book.check(f"{label} verify JSON 可解析", False, (r.stdout + r.stderr)[:300])
    if vj is not None:
        book.check(f"{label} verify 报告恰有 1 个坏块", vj["bad_count"] == 1, f"bad_count={vj['bad_count']}")
        bb = vj["blocks"][bad_block]
        book.check(
            f"{label} 坏块定位到块号 #{bad_block} 及原采样范围 [{info.start},{info.start + info.count})",
            bb["ok"] is False and bb["index"] == bad_block
            and bb["start_frame"] == info.start and bb["end_frame"] == info.start + info.count
            and "CRC" in (bb["reason"] or ""),
            json.dumps(bb, ensure_ascii=False)[:300],
        )
    vrep = verify_cache(str(bad_cache))
    book.check(f"{label} 库 verify_cache 同样定位坏块",
               vrep.bad_count == 1 and not vrep.blocks[bad_block].ok
               and vrep.blocks[bad_block].start == info.start)

    # 5b. 区间命中坏块 -> 拒绝完整导出，且不产出 WAV
    bs, be = info.start + 10, info.start + 60
    bad_out = workdir / f"{label}.hit_bad.wav"
    r = run_cli("pcm_unpack.py", bad_cache, bad_out, "--start", bs, "--end", be)
    combined = r.stdout + r.stderr
    book.check(f"{label} 区间命中坏块时 CLI 退出码 2 并报告无法完整导出",
               r.returncode == 2 and "无法完整导出" in r.stderr
               and f"块 #{bad_block}" in combined and str(info.start) in combined
               and str(info.start + info.count) in combined,
               combined.strip()[:300])
    book.check(f"{label} 命中坏块时不写出残缺 WAV", not bad_out.exists())

    # 跨坏块的更大区间同样拒绝
    cs = max(0, info.start - 40)
    ce = min(N, info.start + info.count + 40)
    r = run_cli("pcm_unpack.py", bad_cache, workdir / f"{label}.cross_bad.wav",
                "--start", cs, "--end", ce)
    book.check(f"{label} 跨坏块区间 [{cs},{ce}) 同样被拒绝",
               r.returncode == 2 and f"块 #{bad_block}" in (r.stdout + r.stderr),
               (r.stderr or r.stdout).strip()[:200])

    # 库层面抛带定位信息的 BlockCorrupt
    try:
        with CacheReader(str(bad_cache)) as reader:
            reader.decode_range(bs, be)
        book.check(f"{label} 库读取坏块抛 BlockCorrupt", False, "未抛异常")
    except BlockCorrupt as e:
        book.check(f"{label} BlockCorrupt 携带正确块号/范围",
                   e.index == bad_block and e.start == info.start and e.count == info.count, str(e))

    # 5c. 更早的好块、以及坏块之后的好块区间仍逐值正确
    r = run_cli("pcm_unpack.py", bad_cache, workdir / f"{label}.earlier_good.wav",
                "--start", 0, "--end", BLOCK)
    book.check(f"{label} 坏块之前的块区间 CLI 导出成功", r.returncode == 0, (r.stderr or r.stdout)[:200])
    if (workdir / f"{label}.earlier_good.wav").exists():
        gw = read_wav(str(workdir / f"{label}.earlier_good.wav"))
        ok, detail = compare_channels(gw.frames, [ch[0:BLOCK] for ch in want])
        book.check(f"{label} 坏块前好块区间逐值一致（坏块不影响前面）", ok, detail)

    later_s, later_e = 1024, N  # 块 #8/#9，均在 bad_block 之后
    later_wav = workdir / f"{label}.later_good.wav"
    r = run_cli("pcm_unpack.py", bad_cache, later_wav, "--start", later_s, "--end", later_e, "--json")
    book.check(f"{label} 坏块之后好块区间 CLI 导出成功", r.returncode == 0, (r.stderr or r.stdout)[:200])
    if later_wav.exists():
        lw = read_wav(str(later_wav))
        ok, detail = compare_channels(lw.frames, [ch[later_s:later_e] for ch in want])
        book.check(f"{label} 后续好块独立区间 [{later_s},{later_e}) 逐值一致", ok, detail)
    with CacheReader(str(bad_cache)) as reader:
        lr = reader.decode_range(1120, N)  # 跨 #8 尾与 #9 短块
    ok, detail = compare_channels(lr.frames, [ch[1120:N] for ch in want])
    book.check(f"{label} 坏缓存中跨后续好块 #8/#9 的区间仍逐值一致", ok, detail)


def main() -> int:
    if len(sys.argv) > 1:
        workdir = Path(sys.argv[1]).expanduser().resolve()
        workdir.mkdir(parents=True, exist_ok=True)
    else:
        workdir = Path(tempfile.mkdtemp(prefix="pcmcache-selftest-"))
    print(f"pcmcache 自检工作目录: {workdir}")

    book = CheckBook()

    mono_want = [ [mono_sample(g) for g in range(N)] ]
    stereo_want = [
        [mono_sample(g) for g in range(N)],
        [right_sample(g) for g in range(N)],
    ]

    mono_wav = workdir / "demo_mono.wav"
    stereo_wav = workdir / "demo_stereo.wav"
    write_source_wav(mono_wav, 1, mono_want)
    write_source_wav(stereo_wav, 2, stereo_want)
    book.check("自生成素材 WAV 写入成功", mono_wav.exists() and stereo_wav.exists())

    # 先确认我们自己的 WAV 读取器能读回标准 wave 写出的文件
    rm = read_wav(str(mono_wav))
    ok, detail = compare_channels(rm.frames, mono_want)
    book.check("wav.read_wav 正确读回自生成单声道素材", ok, detail)
    rs = read_wav(str(stereo_wav))
    ok, detail = compare_channels(rs.frames, stereo_want)
    book.check("wav.read_wav 正确读回自生成立体声素材", ok, detail)

    test_material(
        book, "mono", mono_wav, mono_want, workdir,
        bad_block=5,
        mode_expect={0: ["raw"], 4: ["rice"], 6: ["rice"], 9: ["rice"]},
    )
    test_material(
        book, "stereo", stereo_wav, stereo_want, workdir,
        bad_block=3,
        mode_expect={0: ["raw", "raw"], 4: ["rice", "raw"], 6: ["rice", "rice"], 9: ["rice", "rice"]},
    )

    # 默认块长（1024）路径冒烟：CLI 不带 --block-frames 也能整段往返
    print("\n===== 默认块长 1024 冒烟 =====")
    def_cache = workdir / "mono.default.pcmc"
    r = run_cli("pcm_pack.py", mono_wav, def_cache)
    book.check("默认块长 pcm_pack 退出码 0 且有人可读输出", r.returncode == 0 and "编码完成" in r.stdout, r.stderr[:200])
    def_rt = workdir / "mono.default.rt.wav"
    r = run_cli("pcm_unpack.py", def_cache, def_rt)
    book.check("默认块长 pcm_unpack 退出码 0", r.returncode == 0, r.stderr[:200])
    ok, detail = compare_channels(read_wav(str(def_rt)).frames, mono_want)
    book.check("默认块长整段逐值一致", ok, detail)

    # 非法区间 / 不存在文件的退出码
    r = run_cli("pcm_unpack.py", workdir / "mono.pcmc", workdir / "x.wav", "--start", 99999)
    book.check("越界区间退出码 1", r.returncode == 1, f"rc={r.returncode}")
    r = run_cli("pcm_pack.py", workdir / "does_not_exist.wav", workdir / "x.pcmc")
    book.check("不存在输入文件 pcm_pack 退出码 1", r.returncode == 1, f"rc={r.returncode}")

    report = {
        "workdir": str(workdir),
        "block_frames": BLOCK,
        "sample_rate": RATE,
        "total_frames": N,
        "checks_total": len(book.checks),
        "checks_passed": len(book.checks) - len(book.failures),
        "checks_failed": len(book.failures),
        "failures": [{"name": n, "detail": d} for n, d in book.failures],
        "checks": book.checks,
    }
    (workdir / "selftest_report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    print("\n" + "=" * 60)
    print(f"检查合计 {report['checks_passed']}/{report['checks_total']} 通过；"
          f"报告: {workdir / 'selftest_report.json'}")
    if book.failures:
        print("失败项:")
        for n, d in book.failures:
            print(f"  - {n} :: {d}")
        print("SELFTEST FAILED")
        return 1
    print("ALL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
