#!/usr/bin/env python3
"""小样核对脚本（仅需 Python 标准库；若本机有 ffmpeg 会额外做独立解码对照）。

它会：
1. 重新生成两份小样（GIF+APNG 共 4 个文件 + manifest.json）；
2. 用仓库根目录的 extract_frames.py 跑默认提取，校验编号/时间表/探针像素；
3. 若 PATH 中有 ffmpeg，把 ffmpeg 逐帧导出的 PNG 与本工具结果做
   alpha 与预乘颜色的逐像素对照；
4. 核对「跨循环边界」（--plays 2，第二轮首图与单轮首图逐字节一致）；
5. 核对「只截尾帧一部分」「起点恰在切换点」「终点切在帧中」；
6. 核对 --merge-same 的编号与来源追溯；
7. 构造损坏输入，验证失败时原片不动、上一次成品目录原样保留、无暂存残留；
8. 调用 animframe 的 API 验证「连续读取 == 直接定位」；
9. 运行 tests/ 下的 unittest 套件。

退出码 0 表示全部通过，非 0 表示有失败项。

用法：
    python3 samples/verify_samples.py [--workdir DIR] [--no-regen] [--no-ffmpeg]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

SAMPLES_DIR = Path(__file__).resolve().parent
ROOT = SAMPLES_DIR.parent
sys.path.insert(0, str(ROOT))

from animframe.pngcodec import decode_png_bytes  # noqa: E402

ASSETS = SAMPLES_DIR / "assets"


class Report:
    def __init__(self) -> None:
        self.passed = 0
        self.failed = 0
        self.skipped = 0
        self.failures: list[str] = []

    def check(self, name: str, ok: bool, detail: str = "") -> None:
        if ok:
            self.passed += 1
            print(f"  PASS  {name}" + (f"  — {detail}" if detail else ""))
        else:
            self.failed += 1
            self.failures.append(name)
            print(f"  FAIL  {name}" + (f"  — {detail}" if detail else ""))

    def skip(self, name: str, detail: str = "") -> None:
        self.skipped += 1
        print(f"  SKIP  {name}  — {detail}")

    def section(self, title: str) -> None:
        print(f"\n=== {title} ===")


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def snapshot(dir_path: Path) -> dict[str, str]:
    if not dir_path.exists():
        return {}
    return {
        str(p.relative_to(dir_path)): sha256_file(p)
        for p in dir_path.rglob("*")
        if p.is_file()
    }


def load_frame_png(path: Path):
    w, h, rgba = decode_png_bytes(path.read_bytes())
    return w, h, rgba


def pixel(rgba: bytes, w: int, x: int, y: int):
    i = (y * w + x) * 4
    return tuple(rgba[i : i + 4])


def ref_over(src: list[int], dst: list[int]) -> tuple[int, int, int, int]:
    """独立的浮点 source-over 参考实现（半值向上取整），用于半透明探针。"""
    a = src[3] / 255.0
    out = [int(src[c] * a + dst[c] * (1.0 - a) + 0.5) for c in range(3)]
    return out[0], out[1], out[2], 255


def premultiplied_compare(mine: bytes, ref: bytes) -> tuple[int, int]:
    """返回 (alpha 不一致像素数, 预乘 RGBA 最大通道差)。alpha=0 的 RGB 存储差异不计。"""
    n = len(mine) // 4
    alpha_bad = 0
    max_diff = 0
    for i in range(n):
        ma, ra = mine[4 * i + 3], ref[4 * i + 3]
        if ma != ra:
            alpha_bad += 1
        mp = [mine[4 * i + c] * ma for c in range(3)] + [ma]
        rp = [ref[4 * i + c] * ra for c in range(3)] + [ra]
        max_diff = max(max_diff, max(abs(mp[c] - rp[c]) for c in range(4)))
    return alpha_bad, max_diff


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--workdir", default=str(SAMPLES_DIR / "verify_out"))
    ap.add_argument("--no-regen", action="store_true")
    ap.add_argument("--no-ffmpeg", action="store_true")
    args = ap.parse_args()

    workdir = Path(args.workdir).resolve()
    if workdir.exists():
        shutil.rmtree(workdir)
    workdir.mkdir(parents=True)

    r = Report()

    # 0) 重新生成小样 -------------------------------------------------------
    r.section("0. 生成小样")
    if args.no_regen and (ASSETS / "manifest.json").exists():
        r.check("复用已有 samples/assets", True)
    else:
        proc = subprocess.run(
            [sys.executable, str(SAMPLES_DIR / "make_samples.py")],
            capture_output=True, text=True, cwd=str(ROOT),
        )
        r.check("make_samples.py 成功生成 4 个资产 + manifest", proc.returncode == 0,
                proc.stderr.strip()[-400:] if proc.returncode else "")
    manifest = json.loads((ASSETS / "manifest.json").read_text(encoding="utf-8"))
    assets = manifest["assets"]
    r.check("manifest 含 4 个资产（两场景 × GIF/APNG）", len(assets) == 4,
           f"实际 {len(assets)}")

    default_dirs: dict[str, Path] = {}

    # 1) 默认提取 + 结构/编号/探针 -----------------------------------------
    r.section("1. 默认提取：结构、编号一致性与像素探针")
    for a in assets:
        key = f"{Path(a['file']).stem}_{a['format']}"
        asset_path = ASSETS / a["file"]
        out_dir = workdir / "default" / key
        proc = subprocess.run(
            [sys.executable, str(ROOT / "extract_frames.py"), str(asset_path),
             "-o", str(out_dir)],
            capture_output=True, text=True,
        )
        r.check(f"{a['file']} CLI 退出 0", proc.returncode == 0,
                proc.stderr.strip()[-300:] if proc.returncode else proc.stdout.strip().splitlines()[-1:] )
        if proc.returncode != 0:
            continue
        default_dirs[key] = out_dir

        tl = json.loads((out_dir / "timeline.json").read_text(encoding="utf-8"))
        pngs = sorted(p.name for p in out_dir.glob("[0-9][0-9][0-9][0-9].png"))
        r.check(f"{a['file']} PNG 数 == 源帧数 {a['frame_count']}",
                len(pngs) == a["frame_count"], f"实际 {len(pngs)}: {pngs}")
        r.check(f"{a['file']} timeline.frames 编号与文件名一致",
                [f["index"] for f in tl["frames"]] == list(range(1, a["frame_count"] + 1))
                and [f["file"] for f in tl["frames"]] == [f"{i:04d}.png" for i in range(1, a["frame_count"] + 1)])
        r.check(f"{a['file']} 三张时间表都存在",
                all((out_dir / n).exists() for n in ("timeline.json", "timeline.csv", "timeline_sources.csv")))
        for f in tl["frames"]:
            p = out_dir / f["file"]
            w, h, _ = load_frame_png(p)
            r.check(f"{a['file']} {f['file']} 为完整画布 {a['width']}x{a['height']}",
                    (w, h) == (a["width"], a["height"]))

        for pr in a.get("probes", []):
            w, h, rgba = load_frame_png(out_dir / f"{pr['frame'] + 1:04d}.png")
            got = pixel(rgba, w, pr["x"], pr["y"])
            if "rgba" in pr:
                exp = tuple(pr["rgba"])
                r.check(f"{a['file']} 探针 f{pr['frame']}({pr['x']},{pr['y']}) {pr['what']}",
                        got == exp, f"got={got} exp={exp}")
            else:
                exp = ref_over(pr["blend_over"]["src"], pr["blend_over"]["dst"])
                tol = pr.get("tol", 2)
                ok = all(abs(got[c] - exp[c]) <= tol for c in range(4))
                r.check(f"{a['file']} 混合探针 f{pr['frame']}({pr['x']},{pr['y']}) {pr['what']}",
                        ok, f"got={got} ref_float={exp} tol={tol}")

    # 2) ffmpeg 独立对照 ----------------------------------------------------
    r.section("2. ffmpeg 独立解码对照（可选）")
    ffmpeg = shutil.which("ffmpeg") if not args.no_ffmpeg else None
    if not ffmpeg:
        r.skip("ffmpeg 对照", "PATH 中没有 ffmpeg（或指定了 --no-ffmpeg）；探针与单元测试仍覆盖正确性")
    else:
        ff_root = workdir / "ffref"
        ff_root.mkdir()
        for a in assets:
            key = f"{Path(a['file']).stem}_{a['format']}"
            ref_dir = ff_root / key
            ref_dir.mkdir()
            pat = str(ref_dir / "ref_%02d.png")
            proc = subprocess.run(
                [ffmpeg, "-y", "-v", "error", "-i", str(ASSETS / a["file"]),
                 "-fps_mode", "passthrough", pat],
                capture_output=True, text=True,
            )
            ref_pngs = sorted(ref_dir.glob("ref_*.png"))
            mine_pngs = sorted((default_dirs[key]).glob("[0-9][0-9][0-9][0-9].png")) if key in default_dirs else []
            if proc.returncode != 0:
                r.check(f"ffmpeg 解码 {a['file']}", False, proc.stderr[-300:])
                continue
            r.check(f"ffmpeg 导出帧数与工具一致 ({a['file']})",
                    len(ref_pngs) == len(mine_pngs) == a["frame_count"],
                    f"ffmpeg={len(ref_pngs)} tool={len(mine_pngs)}")
            worst_alpha, worst_premax, compared = 0, 0, 0
            for mp, rp in zip(mine_pngs, ref_pngs):
                w1, h1, m = load_frame_png(mp)
                w2, h2, ref = load_frame_png(rp)
                if (w1, h1) != (w2, h2):
                    continue
                ab, pd_ = premultiplied_compare(m, ref)
                worst_alpha += ab
                worst_premax = max(worst_premax, pd_)
                compared += w1 * h1
            r.check(f"{a['file']} 与 ffmpeg 逐像素一致（alpha 全同、预乘差<=2）",
                    worst_alpha == 0 and worst_premax <= 2,
                    f"alpha 不一致像素={worst_alpha}，预乘最大差={worst_premax}，对比像素={compared}")

    # 3) 跨循环边界 ---------------------------------------------------------
    r.section("3. 跨循环边界：--plays 2")
    xl = manifest["verification"]["cross_loop"]
    restore_gif = ASSETS / xl["asset"]
    loop_dir = workdir / "loop2_restore_gif"
    proc = subprocess.run(
        [sys.executable, str(ROOT / "extract_frames.py"), str(restore_gif),
         "-o", str(loop_dir), "--plays", str(xl["plays"])],
        capture_output=True, text=True,
    )
    r.check("sample_restore.gif --plays 2 退出 0", proc.returncode == 0, proc.stderr[-300:])
    if proc.returncode == 0:
        tl = json.loads((loop_dir / "timeline.json").read_text(encoding="utf-8"))
        pngs = sorted(loop_dir.glob("[0-9][0-9][0-9][0-9].png"))
        r.check(f"展开 PNG 数 = {xl['png_count']}", len(pngs) == xl["png_count"], f"实际 {len(pngs)}")
        rows = tl["frames"]
        r.check("第 1 轮首行 loop=0 / 第 2 轮首行(0006) loop=1",
                rows[0]["sources"][0]["loop"] == 0 and rows[5]["sources"][0]["loop"] == 1)
        r.check("边界时间衔接：0005.end == 0006.start == 500",
                rows[4]["end_ms_exact"] == xl["boundary_ms_exact"]
                and rows[5]["start_ms_exact"] == xl["boundary_ms_exact"],
                f"{rows[4]['end_ms_exact']} / {rows[5]['start_ms_exact']}")
        b1 = (loop_dir / xl["round1_first_file"]).read_bytes()
        b2 = (loop_dir / xl["round2_first_file"]).read_bytes()
        b_single = (default_dirs["sample_restore_gif"] / xl["round1_first_file"]).read_bytes()
        r.check("第二轮首图与第一轮首图逐字节一致", b1 == b2)
        r.check("每轮首图与单独播放(plays=1)的首图逐字节一致", b2 == b_single)

    # APNG 同样跑一次跨循环（额外保险）
    loop_apng = workdir / "loop2_restore_apng"
    proc = subprocess.run(
        [sys.executable, str(ROOT / "extract_frames.py"), str(ASSETS / "sample_restore.apng"),
         "-o", str(loop_apng), "--plays", "2"],
        capture_output=True, text=True,
    )
    if proc.returncode == 0:
        a = (loop_apng / "0001.png").read_bytes()
        b = (loop_apng / "0006.png").read_bytes()
        r.check("sample_restore.apng --plays 2 两轮首图一致", a == b)

    # 4) 截取：尾帧局部 / 切换点 / 帧中切尾 ---------------------------------
    r.section("4. 毫秒截取边界规则")
    tv = manifest["verification"]["tail_partial"]
    alpha_apng = ASSETS / tv["asset"]
    tail_dir = workdir / "tail_partial"
    proc = subprocess.run(
        [sys.executable, str(ROOT / "extract_frames.py"), str(alpha_apng),
         "-o", str(tail_dir), "--start-ms", tv["start_ms"]],
        capture_output=True, text=True,
    )
    r.check("尾帧部分截取(--start-ms 570, 默认 end=T) 退出 0", proc.returncode == 0, proc.stderr[-300:])
    if proc.returncode == 0:
        tl = json.loads((tail_dir / "timeline.json").read_text(encoding="utf-8"))
        rows = tl["frames"]
        r.check("只输出 1 张 PNG（落在最后一帧内）", len(rows) == tv["expect_png_count"], f"实际 {len(rows)}")
        if rows:
            s = rows[0]["sources"][0]
            r.check("对应原帧号 = 5（可追溯）", s["source_frame_number"] == tv["expect_source_frame_number"],
                    f"实际 {s['source_frame_number']}")
            r.check("保留时长 = 100/3 ms（只保留区间内显示时长）",
                    rows[0]["duration_ms_exact"] == tv["expect_kept_ms_exact"],
                    f"实际 {rows[0]['duration_ms_exact']}")
            same = (tail_dir / "0001.png").read_bytes() == (
                default_dirs["sample_alpha_apng"] / tv["expect_same_as_default_file"]
            ).read_bytes()
            r.check("尾帧部分截取的画面与整段提取的第 5 张完全相同（时长被截、画面不截）", same)

    ba = manifest["verification"]["boundary_aligned"]
    ba_dir = workdir / "boundary_aligned"
    proc = subprocess.run(
        [sys.executable, str(ROOT / "extract_frames.py"), str(ASSETS / ba["asset"]),
         "-o", str(ba_dir), "--start-ms", ba["start_ms"]],
        capture_output=True, text=True,
    )
    if proc.returncode == 0:
        tl = json.loads((ba_dir / "timeline.json").read_text(encoding="utf-8"))
        rows = tl["frames"]
        r.check("起点恰在尾帧切换点 1450/3：进入最后一帧、完整 120ms",
                len(rows) == ba["expect_png_count"]
                and rows[0]["duration_ms_exact"] == ba["expect_kept_ms_exact"],
                f"count={len(rows)} dur={rows[0]['duration_ms_exact'] if rows else '?'}")

    em = manifest["verification"]["end_midframe"]
    em_dir = workdir / "end_midframe"
    proc = subprocess.run(
        [sys.executable, str(ROOT / "extract_frames.py"), str(ASSETS / em["asset"]),
         "-o", str(em_dir), "--end-ms", em["end_ms"]],
        capture_output=True, text=True,
    )
    if proc.returncode == 0:
        tl = json.loads((em_dir / "timeline.json").read_text(encoding="utf-8"))
        durs = [f["duration_ms_exact"] for f in tl["frames"]]
        r.check("--end-ms 300 切在第 2 帧中间：2 张，时长 [100,200]",
                durs == em["expect_durations_exact"], f"实际 {durs}")
        b1 = (em_dir / "0001.png").read_bytes() == (default_dirs["sample_alpha_apng"] / "0001.png").read_bytes()
        b2 = (em_dir / "0002.png").read_bytes() == (default_dirs["sample_alpha_apng"] / "0002.png").read_bytes()
        r.check("切出帧的画面与整段提取对应帧逐字节一致", b1 and b2)

    # 起点恰在切换点 t=100 -> 应进入第 2 帧（源帧号 2）完整 250ms
    sw_dir = workdir / "switch_point"
    proc = subprocess.run(
        [sys.executable, str(ROOT / "extract_frames.py"), str(ASSETS / "sample_alpha.apng"),
         "-o", str(sw_dir), "--start-ms", "100", "--end-ms", "350"],
        capture_output=True, text=True,
    )
    if proc.returncode == 0:
        tl = json.loads((sw_dir / "timeline.json").read_text(encoding="utf-8"))
        rows = tl["frames"]
        r.check("t=100 切换点定位到第 2 帧（半开区间进入下一帧）",
                len(rows) == 1 and rows[0]["sources"][0]["source_frame_number"] == 2
                and rows[0]["duration_ms_exact"] == "250",
                f"rows={[(f['sources'][0]['source_frame_number'], f['duration_ms_exact']) for f in rows]}")

    # 5) 合并连续同画面 -----------------------------------------------------
    r.section("5. --merge-same 合并连续同画面且来源可追溯")
    from animframe.apngcodec import write_apng
    from animframe.model import Blend, Disposal

    fix = workdir / "merge_fixture.apng"
    red = bytearray(32 * 32 * 4)
    for i in range(32 * 32):
        red[4 * i : 4 * i + 4] = bytes((220, 40, 40, 255))
    blue = bytearray(32 * 32 * 4)
    for i in range(32 * 32):
        blue[4 * i : 4 * i + 4] = bytes((40, 90, 220, 255))
    mf = [
        {"x": 0, "y": 0, "w": 32, "h": 32, "rgba": bytes(red), "delay_num": 10, "delay_den": 100,
         "disposal": Disposal.LEAVE, "blend": Blend.OVER},
        {"x": 0, "y": 0, "w": 32, "h": 32, "rgba": bytes(red), "delay_num": 10, "delay_den": 100,
         "disposal": Disposal.LEAVE, "blend": Blend.OVER},
        {"x": 0, "y": 0, "w": 32, "h": 32, "rgba": bytes(blue), "delay_num": 10, "delay_den": 100,
         "disposal": Disposal.LEAVE, "blend": Blend.OVER},
    ]
    write_apng(str(fix), 32, 32, mf, loop_count=0)
    unmerged = workdir / "merge_unmerged"
    merged = workdir / "merge_merged"
    p1 = subprocess.run([sys.executable, str(ROOT / "extract_frames.py"), str(fix), "-o", str(unmerged)],
                        capture_output=True, text=True)
    p2 = subprocess.run([sys.executable, str(ROOT / "extract_frames.py"), str(fix), "-o", str(merged),
                        "--merge-same"], capture_output=True, text=True)
    r.check("合并前 3 张 / 合并后 2 张",
            p1.returncode == 0 and p2.returncode == 0
            and len(list(unmerged.glob("[0-9]*.png"))) == 3
            and len(list(merged.glob("[0-9]*.png"))) == 2,
            p2.stderr[-300:] if p2.returncode else "")
    if p2.returncode == 0:
        tl = json.loads((merged / "timeline.json").read_text(encoding="utf-8"))
        rows = tl["frames"]
        srcs1 = [s["source_frame_number"] for s in rows[0]["sources"]]
        r.check("合并行 0001 追溯到源帧 1、2，时长累加 200ms",
                srcs1 == [1, 2] and rows[0]["duration_ms_exact"] == "200"
                and rows[0]["file"] == "0001.png", f"srcs={srcs1} dur={rows[0]['duration_ms_exact']}")
        r.check("合并行 0002 对应源帧 3，时长 100ms，编号连续",
                [s["source_frame_number"] for s in rows[1]["sources"]] == [3]
                and rows[1]["duration_ms_exact"] == "100" and rows[1]["file"] == "0002.png")
        src_csv = (merged / "timeline_sources.csv").read_text(encoding="utf-8-sig").strip().splitlines()
        r.check("timeline_sources.csv 仍逐条保留 3 个来源", len(src_csv) - 1 == 3, f"{len(src_csv) - 1} 行")
        r.check("合并后的 0001.png 与未合并 0001.png 画面字节一致",
                (merged / "0001.png").read_bytes() == (unmerged / "0001.png").read_bytes())

    # 6) 损坏输入安全 --------------------------------------------------------
    r.section("6. 损坏输入：保留原片与之前的成品")
    good_gif = ASSETS / "sample_restore.gif"
    bad_gif = workdir / "bad_truncated.gif"
    good_bytes = good_gif.read_bytes()
    bad_gif.write_bytes(good_bytes[: int(len(good_bytes) * 0.35)])  # 截断
    bad_crc = workdir / "bad_crc.apng"
    apng_bytes = (ASSETS / "sample_alpha.apng").read_bytes()
    mutated = bytearray(apng_bytes)
    mutated[60] ^= 0xFF  # 翻转一个块内字节 -> CRC/zlib 失败
    bad_crc.write_bytes(bytes(mutated))
    garbage = workdir / "not_an_image.bin"
    garbage.write_bytes(b"this is definitely not a gif or png 0000")

    safety_out = workdir / "safety_out"
    p = subprocess.run([sys.executable, str(ROOT / "extract_frames.py"), str(good_gif),
                        "-o", str(safety_out)], capture_output=True, text=True)
    r.check("先导出一份正常成品作为「之前的成品」", p.returncode == 0, p.stderr[-300:])
    before = snapshot(safety_out)
    bad_input_hashes = {str(p): sha256_file(p) for p in (bad_gif, bad_crc, garbage)}

    for bad in (bad_gif, bad_crc, garbage):
        p = subprocess.run([sys.executable, str(ROOT / "extract_frames.py"), str(bad),
                            "-o", str(safety_out)], capture_output=True, text=True)
        r.check(f"损坏输入 {bad.name} 被拒绝（退出码 2）", p.returncode == 2,
                f"rc={p.returncode} stderr={p.stderr.strip()[-200:]}")
        r.check(f"损坏输入 {bad.name} 报错信息清晰", "error:" in p.stderr)
    after = snapshot(safety_out)
    r.check("三次失败后旧成品目录的文件集合与哈希完全不变", before == after,
            f"before={len(before)} after={len(after)}")
    for p, h in bad_input_hashes.items():
        r.check(f"原片 {Path(p).name} 未被修改", sha256_file(Path(p)) == h)
    leftovers = list(workdir.glob("*.staging-*")) + list(safety_out.parent.glob(f".{safety_out.name}.staging-*"))
    r.check("无暂存目录残留", not leftovers, str(leftovers))

    missing = subprocess.run([sys.executable, str(ROOT / "extract_frames.py"),
                              str(workdir / "does_not_exist.gif"), "-o", str(workdir / "x")],
                             capture_output=True, text=True)
    r.check("不存在的输入返回退出码 2", missing.returncode == 2)

    # 7) API：连续读取与直接定位一致 ----------------------------------------
    r.section("7. 同一帧：连续读取与直接定位一致（API 级）")
    from animframe import load_source, render_all, render_at
    for a in assets:
        src = load_source((ASSETS / a["file"]).read_bytes(), path=a["file"])
        states = render_all(src)
        all_ok = all(render_at(src, i) == states[i] for i in range(len(src.frames)))
        r.check(f"{a['file']} render_at(k) == render_all()[k] 对所有帧成立", all_ok)

    # 8) 单元测试 -----------------------------------------------------------
    r.section("8. unittest 测试套件")
    tp = subprocess.run([sys.executable, "-m", "unittest", "discover", "-s", "tests", "-v"],
                        cwd=str(ROOT), capture_output=True, text=True)
    tail = (tp.stdout + tp.stderr).strip().splitlines()
    summary = tail[-1] if tail else ""
    r.check("python3 -m unittest discover -s tests 全部通过", tp.returncode == 0, summary[-200:])

    # 汇总 ------------------------------------------------------------------
    print("\n" + "=" * 64)
    print(f"核对结果：PASS {r.passed}，FAIL {r.failed}，SKIP {r.skipped}")
    if r.failures:
        print("失败项：")
        for f in r.failures:
            print(f"  - {f}")
        print(f"\n工作目录（可查看产物）：{workdir}")
        return 1
    print("全部核对通过。工作目录：" + str(workdir))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
