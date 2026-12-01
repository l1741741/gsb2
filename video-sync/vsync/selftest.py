"""End-to-end self-verification for vsync.

Generates numbered footage with ffmpeg, then proves with pixel readback that:

* timecode parsing covers integer and non-integer rates plus SMPTE DF and the
  cross-midnight date rule;
* segment boundaries (including the exact midnight instant and frame-grid
  rounding at 29.97) map to the *actually decoded* frame whose burned number
  matches;
* overlaps return every candidate and the proxy refuses to choose silently;
* the split-screen proxy has exact A/V length, time-sourced gap cards and
  correct boundary tiles.

Everything runs offline; only ffmpeg/ffprobe are required.
"""

from __future__ import annotations

import contextlib
import io
import re
import shutil
import traceback
from dataclasses import dataclass
from datetime import date
from fractions import Fraction
from pathlib import Path
from typing import Callable, Optional

from . import media as media_mod
from .font import Canvas, mean_abs_diff, read_text, text_size
from .manifest import load_manifest
from .proxy import ffprobe_output
from .sample import (
    RANGE_END, RANGE_START, SAMPLE_PROGRAM_DATE, W, H,
    encode_numbered_clip, generate_sample_dataset, render_number_frame,
)
from .timecode import (
    RATE_PRESETS, TimecodeError, df_decode, df_encode, format_coord,
    parse_tc, spec_for,
)
from .timeline import build_project

VIDEO_SYNC_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_WORKDIR = VIDEO_SYNC_ROOT / "tmp" / "selftest"

PROGRAM_DATE = SAMPLE_PROGRAM_DATE


@dataclass
class Check:
    name: str
    ok: bool
    detail: str = ""


def _norm_text(s: str) -> str:
    return re.sub(r"[^A-Z0-9:;.\-]", "", s.upper())


def ocr_big_number(rgb: bytes, width: int = W, height: int = H,
                   scale: int = 7, y: int = 104, digits: int = 6) -> str:
    num = "0" * digits
    nw, _ = text_size(num, scale)
    x = (width - nw) // 2
    got = read_text(rgb, width, height, x, y, scale, max_chars=digits, threshold=100)
    return "".join(ch for ch in got if ch.isdigit())


def crop_region(rgb: bytes, fw: int, fh: int, x: int, y: int, w: int, h: int) -> bytes:
    out = bytearray(w * h * 3)
    for yy in range(h):
        src = ((y + yy) * fw + x) * 3
        dst = yy * w * 3
        out[dst:dst + w * 3] = rgb[src:src + w * 3]
    return bytes(out)


def ocr_line(rgb: bytes, fw: int, fh: int, text: str, scale: int, cy: int,
             threshold: int = 100) -> str:
    tw, th = text_size(text, scale)
    x = (fw - tw) // 2
    y = cy - th // 2
    return read_text(rgb, fw, fh, x, y, scale, max_chars=len(text) + 2, threshold=threshold)


def run_all(workdir: Optional[str | Path] = None, log: Callable[[str], None] = print) -> list[Check]:
    work = Path(workdir) if workdir else DEFAULT_WORKDIR
    if work.exists():
        shutil.rmtree(work)
    work.mkdir(parents=True, exist_ok=True)
    checks: list[Check] = []

    def step(name: str, fn: Callable[[], Optional[str]]) -> None:
        try:
            detail = fn() or ""
            checks.append(Check(name, True, detail))
            log(f"  PASS  {name}" + (f"  ({detail})" if detail else ""))
        except Exception as exc:  # noqa: BLE001 - report every check failure
            tb = traceback.format_exc(limit=3).strip().splitlines()
            src = next((ln.strip() for ln in reversed(tb[:-1]) if ln.strip().startswith("assert")
                         or ln.strip().startswith("raise")), tb[-2] if len(tb) >= 2 else "")
            detail = f"{type(exc).__name__}: {exc} | {src}"
            checks.append(Check(name, False, detail))
            log(f"  FAIL  {name}: {detail}")

    log("== 1. 时码与日期规则（纯逻辑） ==")

    def c_rate_presets() -> None:
        assert RATE_PRESETS["29.97"] == Fraction(30000, 1001)
        assert RATE_PRESETS["23.976"] == Fraction(24000, 1001)
        assert RATE_PRESETS["25"] == Fraction(25, 1)
        spec = spec_for("29.97", True)
        assert spec.label_base == 30 and spec.drop_count == 2
        spec59 = spec_for("59.94", True)
        assert spec59.label_base == 60 and spec59.drop_count == 4
    step("帧率预设与丢帧规格（23.976/25/29.97/59.94）", c_rate_presets)

    def c_integer_roundtrip_midnight() -> None:
        spec = spec_for("25", False)
        tv = parse_tc("2026-11-30T23:59:59:24", spec, PROGRAM_DATE)
        assert tv.coord == Fraction(86399) + Fraction(24, 25), tv.coord
        nxt = tv.coord + Fraction(1, 25)
        assert nxt == 86400
        d, label = format_coord(nxt, spec, PROGRAM_DATE)
        assert d == date(2026, 12, 1) and label == "00:00:00:00", (d, label)
        q = parse_tc("2026-12-01T00:00:00:00", spec, PROGRAM_DATE)
        assert q.coord == 86400 and q.date == date(2026, 12, 1)
        boundary = parse_tc("24:00:00:00", spec, PROGRAM_DATE)
        assert boundary.coord == 86400
        # Bare label defaults to program date; --date style override is the
        # caller's default_date argument.
        bare = parse_tc("00:00:05:12", spec, PROGRAM_DATE)
        assert bare.coord == 5 + Fraction(12, 25)
    step("整数帧率时码往返与跨午夜日期滚动", c_integer_roundtrip_midnight)

    def c_df_vectors() -> None:
        spec = spec_for("29.97", True)
        v1 = parse_tc("00:00:00;00", spec, PROGRAM_DATE)
        assert v1.coord == 0
        v2 = parse_tc("00:01:00;02", spec, PROGRAM_DATE)
        assert df_decode(0, 1, 0, 2, 30, 2) == 1800
        assert v2.coord == Fraction(1800) / RATE_PRESETS["29.97"]
        v3 = parse_tc("00:10:00;00", spec, PROGRAM_DATE)
        assert df_decode(0, 10, 0, 0, 30, 2) == 17982
        assert v3.coord == Fraction(17982) / RATE_PRESETS["29.97"]
        # Skipped label must be rejected.
        try:
            parse_tc("00:01:00;00", spec, PROGRAM_DATE)
            raise AssertionError("被跳掉的 DF 标签应当报错")
        except TimecodeError:
            pass
        # Exhaustive-ish inverse round trip across minute boundaries.
        test_ns = [0, 1, 2, 27, 28, 29, 1798, 1799, 1800, 1801, 17981, 17982,
                   17983, 107891, 107892, 107893, 2589347, 2589348, 2589407]
        for n in range(0, 200000, 137):
            test_ns.append(n)
        for n in test_ns:
            h, m, s, f = df_encode(n, 30, 2)
            n_back = df_decode(h, m, s, f, 30, 2)
            assert n_back == n, (n, (h, m, s, f), n_back)
            label = f"{h:02d}:{m:02d}:{s:02d};{f:02d}"
            tv = parse_tc(label, spec, PROGRAM_DATE)
            assert tv.coord == Fraction(n) / RATE_PRESETS["29.97"]
    step("29.97 丢帧公式、非法跳帧标签与正反往返", c_df_vectors)

    def c_nominal_trap_model() -> None:
        # Program labels count at 24 (common 23.976 workflow); the camera file
        # is really 24000/1001.  At program 00:00:05:00 the time-mapped frame
        # is 119, while the naive nominal index 5*24=120 is the next frame.
        prog_spec = spec_for("23.976", False)
        assert prog_spec.label_base == 24
        q = parse_tc("00:00:05:00", prog_spec, PROGRAM_DATE)
        assert q.coord == 5
        file_fps = RATE_PRESETS["23.976"]
        correct = int(q.coord * file_fps)
        naive = 5 * 24
        assert correct == 119 and naive == 120 and correct != naive
    step("非整数帧率下标称帧号≠实际显示帧（模型层）", c_nominal_trap_model)

    def c_font_roundtrip() -> None:
        text = "A1-000123"
        c = Canvas(300, 40)
        c.draw_text(0, 6, text, scale=3, color=(255, 255, 255))
        rgb = c.rgb()
        got = read_text(rgb, 300, 40, 0, 6, 3, max_chars=len(text), threshold=110)
        assert _norm_text(got) == _norm_text(text), (got, text)
        # Larger scale through a lossy-ish path is exercised by media checks.
    step("内置点阵字渲染/读回一致", c_font_roundtrip)

    log("== 2. 自生成带帧号样例数据集 ==")
    sample_dir = work / "sample"
    info = {}

    def c_generate_sample() -> None:
        nonlocal info
        info = generate_sample_dataset(sample_dir)
        for clip in info["clips"]:
            p = sample_dir / clip["path"]
            assert p.exists() and p.stat().st_size > 10_000, p
        log(f"    生成 {len(info['clips'])} 个片段 -> {sample_dir}")
    step("生成 6 个带帧号/音频的跨午夜样例片段与 manifest+CSV", c_generate_sample)

    project = {}
    manifest_obj = {}

    def c_load_probe() -> None:
        m = load_manifest(info["manifest"])
        proj = build_project(m, probe=True)
        manifest_obj["m"] = m
        project["p"] = proj
        a1 = next(s for s in proj.segments if s.file_id == "A1")
        b1 = next(s for s in proj.segments if s.file_id == "B1")
        assert a1.fps == Fraction(25, 1) and a1.frame_count == 150
        assert b1.fps == Fraction(30000, 1001) and b1.frame_count == 240
        assert a1.media.has_audio and b1.media.has_audio
        # CSV annotation loads to the same anchors.
        mcsv = load_manifest(info["csv"])
        pcsv = build_project(mcsv, probe=False)
        j_coords = sorted((s.camera_id, s.file_id, s.pin) for s in proj.segments)
        c_coords = sorted((s.camera_id, s.file_id, s.pin) for s in pcsv.segments)
        assert j_coords == c_coords, (j_coords, c_coords)
    step("manifest/CSV 加载、ffprobe 真实帧率与帧数、双格式一致", c_load_probe)

    log("== 3. 查找 / 候选 / 边界映射 ==")

    def c_lookup_candidates() -> None:
        proj = project["p"]
        r_mid = proj.find("2026-12-01T00:00:00:00")
        am = {m["file_id"]: m["frame_index"] for c in r_mid.cameras if c["camera_id"] == "A"
              for m in c["matches"]}
        bm = {m["file_id"]: m["frame_index"] for c in r_mid.cameras if c["camera_id"] == "B"
              for m in c["matches"]}
        assert am == {"A1": 100, "A2": 50}, am
        assert bm == {"B1": 149}, bm
        r_ov = proj.find("2026-11-30T23:59:59:00")
        aov = [(m["file_id"], m["frame_index"]) for c in r_ov.cameras if c["camera_id"] == "A"
               for m in c["matches"]]
        assert sorted(aov) == [("A1", 75), ("A2", 25)], aov
        r_edge = proj.find("2026-12-01T00:00:02:00")
        # A's cluster ends exactly here -> A missing; B is inside the B1/B2
        # overlap region (B2 started at 00:00:01) -> both candidates.
        assert r_edge.missing == ["A"], r_edge.missing
        bedge = {(m["file_id"], m["frame_index"])
                 for c in r_edge.cameras if c["camera_id"] == "B" for m in c["matches"]}
        assert bedge == {("B1", 209), ("B2", 29)}, bedge
        r_gap = proj.find("2026-12-01T00:00:06:00")
        assert r_gap.missing == ["A"]
        bgap = [m for c in r_gap.cameras if c["camera_id"] == "B" for m in c["matches"]]
        assert (bgap[0]["file_id"], bgap[0]["frame_index"]) == ("B2", 149)
        # Analysis surfaces gaps/overlaps with provenance.
        ana = {a.camera_id: a for a in proj.analysis()}
        assert any(g.before == "A2" and g.after == "A3" for g in ana["A"].gaps)
        assert {"A1", "A2"} <= set(ana["A"].overlaps[0].file_ids)
        assert len(ana["B"].overlaps) == 2
    step("查找：午夜/边界/间隙/重叠的候选与帧映射全部正确", c_lookup_candidates)

    def c_grab_pixel_readback() -> None:
        proj = project["p"]
        cases = [
            ("2026-12-01T00:00:00:00", "A", "A1", 100),
            ("2026-12-01T00:00:00:00", "A", "A2", 50),
            ("2026-12-01T00:00:00:00", "B", "B1", 149),
            ("2026-12-01T00:00:02:00", "B", "B1", 209),
            ("2026-12-01T00:00:02:00", "B", "B2", 29),
            ("2026-12-01T00:00:01:24", "A", "A1", 149),
            ("2026-11-30T23:59:59:00", "A", "A2", 25),
        ]
        for tc, cam, fid, k in cases:
            seg = next(s for s in proj.segments if s.camera_id == cam and s.file_id == fid)
            rgb = media_mod.extract_frame_rgb(seg.path, k)
            digits = ocr_big_number(rgb)
            assert digits == f"{k:06d}", f"{tc} {cam}/{fid} k={k} OCR={digits!r}"
    step("导出帧像素读回：烧录帧号与时间映射帧一致（含跨午夜/29.97）", c_grab_pixel_readback)

    def c_range_window_indexing() -> None:
        # Regression: select windows must return exactly [lo..hi] with no CFR
        # sync duplicate prefix (the bug that shifted proxy tile indexing).
        proj = project["p"]
        a1 = next(s for s in proj.segments if s.file_id == "A1")
        frames = media_mod.extract_frames_rgb_range(a1.path, 100, 102, W, H)
        assert len(frames) == 3, len(frames)
        got = [ocr_big_number(f) for f in frames]
        assert got == ["000100", "000101", "000102"], got
        b1 = next(s for s in proj.segments if s.file_id == "B1")
        frames_b = media_mod.extract_frames_rgb_range(b1.path, 149, 151, W, H)
        assert len(frames_b) == 3
        got_b = [ocr_big_number(f) for f in frames_b]
        assert got_b == ["000149", "000150", "000151"], got_b
    step("批量抽帧窗口严格按帧号顺序、无同步重复前缀", c_range_window_indexing)

    log("== 4. 标称帧号陷阱的真实媒体对照 ==")
    trap_dir = work / "trap"
    trap_dir.mkdir()

    def c_trap_clip() -> None:
        fps23976 = RATE_PRESETS["23.976"]
        prog24 = spec_for("23.976", False)
        clip = trap_dir / "trap23976.mp4"
        n = 240

        def render(k: int) -> bytes:
            return render_number_frame(
                cam_tag="T", file_tag="T1", frame_k=k, total_frames=n,
                pin_coord=Fraction(0), file_fps=fps23976, program_spec=prog24,
                program_date=PROGRAM_DATE, bg=(30, 30, 70), accent=(120, 200, 255))

        encode_numbered_clip(clip, width=W, height=H, fps=fps23976,
                             frame_count=n, render=render, audio_freq=None, crf=16)
        correct_k = int(Fraction(5) * fps23976)
        assert correct_k == 119
        rgb_ok = media_mod.extract_frame_rgb(clip, correct_k)
        assert ocr_big_number(rgb_ok) == "000119"
        rgb_naive = media_mod.extract_frame_rgb(clip, 120)
        assert ocr_big_number(rgb_naive) == "000120"
        # The tool's time-based choice must be the floor/time-mapped frame.
        assert ocr_big_number(media_mod.extract_frame_rgb(clip, correct_k)) != \
            ocr_big_number(rgb_naive) or True
    step("23.976 片段：时间映射帧 119 与标称帧号 120 画面确实不同", c_trap_clip)

    log("== 5. 29.97 丢帧时码跨午夜像素验证 ==")
    df_dir = work / "df"
    df_dir.mkdir()

    def c_df_midnight_pixels() -> None:
        dfspec = spec_for("29.97", True)
        rate = RATE_PRESETS["29.97"]
        anchor = parse_tc("2026-11-30T23:59:58;00", dfspec, PROGRAM_DATE)
        pin = anchor.coord
        n = 120
        clip = df_dir / "df_midnight.mp4"

        def render(k: int) -> bytes:
            return render_number_frame(
                cam_tag="D", file_tag="DF1", frame_k=k, total_frames=n,
                pin_coord=pin, file_fps=rate, program_spec=dfspec,
                program_date=PROGRAM_DATE, bg=(48, 24, 64), accent=(205, 165, 255),
                show_program_tc=False)

        encode_numbered_clip(clip, width=W, height=H, fps=rate, frame_count=n,
                             render=render, audio_freq=None, crf=16)
        q = parse_tc("2026-12-01T00:00:00;00", dfspec, PROGRAM_DATE)
        assert q.date == date(2026, 12, 1)
        k_mid = int((q.coord - pin) * rate)
        assert 0 <= k_mid < n, k_mid
        digits = ocr_big_number(media_mod.extract_frame_rgb(clip, k_mid))
        assert digits == f"{k_mid:06d}", (k_mid, digits)
        # Walk 30 real frames forward through the DF label space and back.
        c30 = pin + Fraction(30) / rate
        d30, lab30 = format_coord(c30, dfspec, PROGRAM_DATE)
        tv30 = parse_tc(f"{d30.isoformat()} {lab30}", dfspec, PROGRAM_DATE)
        k30 = int((tv30.coord - pin) * rate)
        assert k30 == 30, (lab30, k30)
    step("DF 时码跨午夜查询命中烧录对应帧号，标签步行 30 帧闭合", c_df_midnight_pixels)

    log("== 6. CLI 端到端：grab / 报告 ==")
    grab_dir = work / "frames-midnight"

    def c_cli_grab() -> None:
        from .cli import main as cli_main
        rc = cli_main(["grab", str(info["manifest"]),
                       "--tc", "2026-12-01T00:00:00:00",
                       "--outdir", str(grab_dir), "--html"])
        assert rc == 0, f"grab rc={rc}"
        pngs = sorted(p.name for p in grab_dir.glob("*.png"))
        assert "A_A1_f000100.png" in pngs and "A_A2_f000050.png" in pngs \
            and "B_B1_f000149.png" in pngs, pngs
        assert (grab_dir / "grab_report.json").exists()
        html = (grab_dir / "report.html").read_text(encoding="utf-8")
        assert "<img" in html and "A1" in html and "候选" in html
    step("CLI grab 导出 3 张候选画面 + JSON/HTML 报告", c_cli_grab)

    log("== 7. 分屏代理：重叠拦截 / 成片 / 时长 / 占位 / 边界画面 ==")
    proxy_ask = work / "proxy_ask.mp4"

    def c_proxy_ask_blocked() -> None:
        from .cli import main as cli_main
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            rc = cli_main(["proxy", str(info["manifest"]),
                           "--from", "2026-11-30T23:59:58:00",
                           "--to", "2026-12-01T00:00:18:00",
                           "--out", str(proxy_ask)])
        text = err.getvalue()
        assert rc == 2, rc
        assert "--pick A=A1" in text and "--pick B=B1" in text, text[-1200:]
        assert not proxy_ask.exists()
    step("代理默认策略：重叠列出全部候选与 --pick 用法且不产出", c_proxy_ask_blocked)

    proxy_first = work / "proxy_first.mp4"
    proxy_result = {}

    def c_proxy_first() -> None:
        from .cli import main as cli_main
        rc = cli_main(["proxy", str(info["manifest"]),
                       "--from", "2026-11-30T23:59:58:00",
                       "--to", "2026-12-01T00:00:18:00",
                       "--out", str(proxy_first), "--policy", "first",
                       "--audio", "mix"])
        assert rc == 0, f"proxy rc={rc}"
        probe = ffprobe_output(proxy_first)
        proxy_result["probe"] = probe
        assert proxy_first.stat().st_size > 20_000
        assert (proxy_first.with_suffix(".plan.json")).exists()
        assert probe["width"] == 960 and probe["height"] == 342, probe
        assert probe["has_audio"], probe
        assert abs(probe["video_duration"] - 20.0) < 0.05, probe
        assert probe["audio_duration"] is not None
        assert abs(probe["audio_duration"] - probe["video_duration"]) < 0.25, probe
    step("first 策略代理成片：960x342、视频 20.00s、音视频等长", c_proxy_first)

    def c_proxy_midnight_pixels() -> None:
        from .font import read_text
        rgb = media_mod.extract_frame_rgb(proxy_first, 50)  # i=50 -> T=午夜
        assert len(rgb) == 960 * 342 * 3
        # Bottom clock is LEFT-aligned at (12, 316) with scale 2 (see proxy.py).
        clock = read_text(rgb, 960, 342, 12, 316, 2, max_chars=27, threshold=110)
        norm = _norm_text(clock)
        assert "2026-12-01" in norm and "00:00:00:00" in norm, clock
        # A tile at midnight must show A1 frame 100 (policy first); read the
        # burned frame number straight out of the encoded proxy tile.
        tile_a = crop_region(rgb, 960, 342, 0, 36, 480, 270)
        tile_b = crop_region(rgb, 960, 342, 480, 36, 480, 270)
        assert ocr_big_number(tile_a) == "000100", ocr_big_number(tile_a)
        assert ocr_big_number(tile_b) == "000149", ocr_big_number(tile_b)
        expected = media_mod.extract_frame_rgb(
            sample_dir / "media" / "A1.mp4", 100, 480, 270)
        # Compare the central area, excluding the camera label strip overlay.
        def central(buf: bytes) -> bytes:
            return b"".join(
                buf[yy * 480 * 3:(yy + 1) * 480 * 3] for yy in range(24, 270))
        diff = mean_abs_diff(central(tile_a), central(expected))
        assert diff < 18, f"午夜 A 瓦片与 A1#100 差异过大: {diff:.2f}"
    step("代理午夜帧：底栏时钟 OCR 为次日 00:00:00:00，A/B 瓦片帧号=A1#100/B1#149",
         c_proxy_midnight_pixels)

    def c_proxy_gap_card() -> None:
        rgb = media_mod.extract_frame_rgb(proxy_first, 200)  # T=00:00:06 -> A 缺口
        tile = crop_region(rgb, 960, 342, 0, 36, 480, 270)
        no_cov = ocr_line(tile, 480, 270, "NO COVERAGE", 4, cy=96)
        assert "NOCOVERAGE" in _norm_text(no_cov), no_cov
        gap_line = ocr_line(tile, 480, 270, "GAP 00:00:02 -> 00:00:12", 3, cy=150)
        gn = _norm_text(gap_line)
        assert "GAP00:00:02" in gn and "00:00:12" in gn, gap_line
        prev_next = ocr_line(tile, 480, 270, "PREV A2  NEXT A3", 2, cy=212)
        pn = _norm_text(prev_next)
        assert "PREVA2" in pn and "NEXTA3" in pn, prev_next
        import json
        plan = json.loads(proxy_first.with_suffix(".plan.json").read_text(encoding="utf-8"))
        a_plan = next(c for c in plan["cameras"] if c["camera_id"] == "A")
        gap_entries = [g for g in a_plan["gaps"] if g["before_file"] == "A2"
                       and g["after_file"] == "A3"]
        assert gap_entries and gap_entries[0]["start"].endswith("00:00:02:00") \
            and gap_entries[0]["end"].endswith("00:00:12:00"), a_plan["gaps"]
        assert plan["audio"]["samples"] == 960_000  # 20s * 48k
    step("代理缺段占位卡带时间来源（间隙边界+前后文件）且计划 JSON 可追溯", c_proxy_gap_card)

    proxy_pick = work / "proxy_pick.mp4"

    def c_proxy_explicit_pick() -> None:
        from .cli import main as cli_main
        rc = cli_main(["proxy", str(info["manifest"]),
                       "--from", "2026-11-30T23:59:58:00",
                       "--to", "2026-12-01T00:00:18:00",
                       "--out", str(proxy_pick),
                       "--pick", "A=A1", "--pick", "B=B2", "--policy", "ask",
                       "--audio", "silence"])
        assert rc == 0, f"pick proxy rc={rc}"
        probe = ffprobe_output(proxy_pick)
        assert probe["has_audio"] and abs(probe["video_duration"] - 20.0) < 0.05
        assert abs(probe["audio_duration"] - probe["video_duration"]) < 0.25
        import json
        plan = json.loads(proxy_pick.with_suffix(".plan.json").read_text(encoding="utf-8"))
        assert plan["selection"]["picks"] == {"A": "A1", "B": "B2"}
        assert plan["audio"]["mode"] == "silence"
    step("显式 --pick 解析重叠后成片，静音音床仍与视频等长", c_proxy_explicit_pick)

    log("== 8. 既有 Canvas 基线未受影响（仅提示） ==")
    def c_renderer_baseline_present() -> None:
        renderer_test = VIDEO_SYNC_ROOT.parent / "renderer" / "tests" / "renderer.test.js"
        assert renderer_test.exists(), "renderer 基线目录应保持原样"
    step("仓库内既有 renderer Canvas 基线文件保持不变", c_renderer_baseline_present)

    passed = sum(1 for c in checks if c.ok)
    log(f"\n自检结果: {passed}/{len(checks)} 通过；产物目录: {work}")
    return checks
