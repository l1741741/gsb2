"""端到端自检场景矩阵。

覆盖交付要求的关键风险点, 全部使用 :mod:`audio_delivery.fixtures` 生成的
自生成标识音样例(不依赖任何外部素材/网络):

* 富场景: 同语言音轨在不同片段流顺序不同、双同语言轨歧义(显式选备选并验证
  选中频率)、无标签轨(显式选择)、缺轨(silence/stop)、头部偏移、槽内偏移、
  源长于槽位的切尾;
* 两层切点核对: 编码前 PCM 主轨(样本级, 漂移仅检测量化)与最终 MP4 解码
  (AAC 后, 宽容差)都按 markers 的累计切点核对标识音起播;
* 阻断矩阵: auto_blocked / stop / crosslang 三种清单必须以正确 code 阻断;
* 顺序不变性: 同一批中英轨在两种相反流顺序的夹具上自动归并, 输出频率序列
  与切点一致;
* CLI 接线: ``plan`` 成功/阻断的退出码。

``python3 -m audio_delivery.cli selftest`` 与人读输出;
``tests/test_delivery_e2e.py`` 以 unittest 断言同一矩阵。
"""

from __future__ import annotations

import csv
import json
import tempfile
import traceback
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from .errors import SelectionBlocked
from .fixtures import (
    ALL_CODEBOOK,
    create_order_project,
    create_rich_fixture,
    rich_manifest_dict,
    write_manifest,
)
from .ffmpeg_tools import decode_mono_wav
from .tones import (
    ToneEvent,
    analyze_bursts,
    bursts_with_freq,
    rms_window,
    verify_timeline,
)


@dataclass
class Check:
    name: str
    ok: bool
    detail: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {"name": self.name, "ok": self.ok, "detail": self.detail}


@dataclass
class SelftestReport:
    workdir: Path
    checks: list[Check] = field(default_factory=list)
    artifacts: dict[str, str] = field(default_factory=dict)

    @property
    def ok(self) -> bool:
        return all(c.ok for c in self.checks)

    def to_dict(self) -> dict[str, Any]:
        return {
            "workdir": str(self.workdir),
            "ok": self.ok,
            "checks": [c.to_dict() for c in self.checks],
        }


def _quiet(_msg: str = "") -> None:
    pass


def _add(checks: list[Check], name: str, ok: bool, detail: str = "") -> None:
    checks.append(Check(name, bool(ok), detail))


def _scenario(checks: list[Check], name: str, fn: Callable[[], str]) -> None:
    try:
        detail = fn()
        _add(checks, name, True, detail or "ok")
    except Exception as exc:  # noqa: BLE001 - 自检需要把任何失败记为检查项
        tb = traceback.format_exc()
        _add(checks, name, False, f"{type(exc).__name__}: {exc}\n{tb[-1500:]}")


def _drift_summary(rep: dict[str, Any]) -> tuple[float, list[float]]:
    drifts = [m["drift"] for m in rep["matches"] if m.get("ok") and m.get("drift") is not None]
    return (max((abs(d) for d in drifts), default=0.0), drifts)


def run_selftest(workdir: str | Path | None = None, *,
                 log: Callable[[str], None] | None = None) -> SelftestReport:
    log = log or _quiet
    if workdir is None:
        workdir = Path(tempfile.mkdtemp(prefix="audio-delivery-selftest-"))
    workdir = Path(workdir)
    workdir.mkdir(parents=True, exist_ok=True)
    checks: list[Check] = []
    report = SelftestReport(workdir=workdir)

    # 延迟导入, 避免 cli <-> selftest 循环
    from . import cli as cli_mod
    from .build import build_project
    from .manifest import load_manifest

    # ---- 0) ffmpeg 可用性 ----
    from .ffmpeg_tools import FFMPEG_BIN, FFPROBE_BIN
    import shutil
    ff_ok = bool(shutil.which(FFMPEG_BIN) or Path(FFMPEG_BIN).exists()) and \
        bool(shutil.which(FFPROBE_BIN) or Path(FFPROBE_BIN).exists())
    _add(checks, "env.ffmpeg_available", ff_ok, f"ffmpeg={FFMPEG_BIN} ffprobe={FFPROBE_BIN}")
    if not ff_ok:
        report.checks = checks
        return report

    # ---- 1) 富夹具生成 ----
    rich_root = workdir / "rich"
    fx = create_rich_fixture(rich_root)
    masters_ok = all(fx.master_path(s).is_file() for s in fx.segs)
    _add(checks, "fixture.rich_masters_generated", masters_ok,
         f"{len(fx.segs)} segments under {rich_root}")
    order_a = create_order_project(workdir / "order", "mixed")
    order_b = create_order_project(workdir / "order", "swapped")
    _add(checks, "fixture.order_projects_generated",
         order_a.manifest.is_file() and order_b.manifest.is_file(),
         f"{order_a.root} ; {order_b.root}")

    # ---- 2) 四份富场景清单 ----
    man_silence = write_manifest(
        rich_root / "manifest.json",
        rich_manifest_dict(fx, policy="silence", picks_mode="explicit",
                           project="rich-silence", out_dir="delivery_out"))
    man_stop = write_manifest(
        rich_root / "manifest.stop.json",
        rich_manifest_dict(fx, policy="stop", picks_mode="explicit",
                           project="rich-stop", out_dir="delivery_stop"))
    man_blocked = write_manifest(
        rich_root / "manifest.blocked.json",
        rich_manifest_dict(fx, policy="silence", picks_mode="auto_blocked",
                           project="rich-blocked", out_dir="delivery_blocked"))
    man_cross = write_manifest(
        rich_root / "manifest.cross.json",
        rich_manifest_dict(fx, policy="silence", picks_mode="crosslang",
                           project="rich-cross", out_dir="delivery_cross"))

    # ---- 3) 快乐路径构建 ----
    result = {}

    def _build_happy() -> str:
        r = build_project(man_silence, log=log)
        result["r"] = r
        if not r.verification.ok:
            failed = [c for c in r.verification.checks if not c.ok]
            raise AssertionError("读回验证失败: " + "; ".join(f"{c.name}:{c.detail}" for c in failed))
        return (f"video={r.video_out.name}; checks={len(r.verification.checks)}; "
                f"total={r.total_sec:.3f}s/{r.total_samples} samples")

    _scenario(checks, "build.rich_happy_and_readback", _build_happy)

    if "r" in result:
        r = result["r"]
        markers = json.loads(r.markers_path.read_text(encoding="utf-8"))
        cuts_by_seg = {c["segment_id"]: c for c in markers["cuts"]}
        events, forbidden = fx.expected_events(cuts_by_seg)
        analysis_dir = workdir / "analysis"
        analysis_dir.mkdir(exist_ok=True)

        # ---- 4) 编码前主轨: 样本级切点/顺序/频率 ----
        for tid in ("zh", "en"):
            def _master_tone(tid=tid) -> str:
                rep = verify_timeline(r.master_paths[tid], events[tid],
                                      time_tol=0.05, rms_thresh=0.05)
                max_d, drifts = _drift_summary(rep)
                if not rep["all_ok"]:
                    bad = [m for m in rep["matches"] if not m["ok"]]
                    raise AssertionError(
                        f"{tid} 主轨标识音核对失败: "
                        + "; ".join(f"{m['id']}({m['reason']})" for m in bad)
                        + f"; unmatched={rep['unmatched_bursts']}")
                if max_d > 0.04:
                    raise AssertionError(f"{tid} 主轨最大起播漂移 {max_d * 1000:.1f}ms > 40ms")
                if drifts and abs(drifts[-1]) > 0.025:
                    raise AssertionError(
                        f"{tid} 末段漂移 {drifts[-1] * 1000:.1f}ms 异常, 疑似累计偏移")
                return (f"{len(rep['matches'])} 事件全中; 最大漂移 {max_d * 1000:.1f}ms; "
                        f"drifts_ms={[round(d * 1000, 1) for d in drifts]}")

            _scenario(checks, f"tone.master_{tid}_order_cuts", _master_tone)

        # ---- 5) 最终 MP4 解码: 交付件层面的顺序/切点 ----
        final_decoded: dict[str, Path] = {}
        for k, tid in enumerate(("zh", "en")):
            def _final_tone(k=k, tid=tid) -> str:
                dst = analysis_dir / f"final_{tid}.wav"
                decode_mono_wav(r.video_out, dst, audio_stream=k)
                final_decoded[tid] = dst
                rep = verify_timeline(dst, events[tid], time_tol=0.20, rms_thresh=0.05)
                max_d, _ = _drift_summary(rep)
                if not rep["all_ok"]:
                    bad = [m for m in rep["matches"] if not m["ok"]]
                    raise AssertionError(
                        f"MP4 {tid} 轨标识音核对失败: "
                        + "; ".join(f"{m['id']}({m['reason']})" for m in bad)
                        + f"; unmatched={rep['unmatched_bursts']}")
                if max_d > 0.20:
                    raise AssertionError(f"MP4 {tid} 最大漂移 {max_d * 1000:.0f}ms > 200ms")
                return f"{len(rep['matches'])} 事件全中; 最大漂移 {max_d * 1000:.0f}ms"

            _scenario(checks, f"tone.final_mp4_{tid}", _final_tone)

        # ---- 6) 显式选择生效: 备选频率出现、未选同语言轨/切尾音不出现 ----
        codebook = ALL_CODEBOOK
        for fb in forbidden:
            def _forbid(fb=fb) -> str:
                tid = fb["track"]
                hits_master = bursts_with_freq(r.master_paths[tid], fb["freq"], codebook,
                                               window=fb["window"])
                hits_final = []
                if tid in final_decoded:
                    hits_final = bursts_with_freq(final_decoded[tid], fb["freq"], codebook,
                                                  window=fb["window"])
                if hits_master or hits_final:
                    raise AssertionError(
                        f"{fb['why']}: 仍检测到 {fb['freq']}Hz "
                        f"(master={len(hits_master)}, final={len(hits_final)})")
                return f"{fb['freq']}Hz 在 {fb['seg']}/{tid} 窗口缺席(符合预期): {fb['why']}"

            _scenario(checks, f"tone.forbidden_{fb['code'] if 'code' in fb else fb['freq']}",
                      _forbid)

        # ---- 7) 缺轨补静音: s4/en 槽位无声, 且不含中文标识音(不借语言) ----
        s4 = cuts_by_seg["s4"]

        def _silence_master() -> str:
            rms = rms_window(r.master_paths["en"], s4["start_sec"], s4["end_sec"])
            if rms > 0.002:
                raise AssertionError(f"en 主轨 s4 补静音槽 RMS={rms:.5f} 非静音")
            return f"en 主轨 s4 槽 RMS={rms:.6f} (精确静音块)"

        _scenario(checks, "missing.silence_slot_master", _silence_master)

        def _silence_final() -> str:
            if "en" not in final_decoded:
                raise AssertionError("最终 en 解码文件未生成")
            rms = rms_window(final_decoded["en"], s4["start_sec"], s4["end_sec"])
            if rms > 0.03:
                raise AssertionError(f"MP4 en 轨 s4 槽 RMS={rms:.4f} 过高(AAC 后应近静音)")
            borrowed = bursts_with_freq(final_decoded["en"], 880.0, codebook,
                                        window=(s4["start_sec"], s4["end_sec"]))
            if borrowed:
                raise AssertionError("en 缺轨槽位出现了 zh 的 880Hz 标识音(发生语言借用!)")
            return f"MP4 en s4 槽 RMS={rms:.5f}; 无 zh 880Hz 串音"

        _scenario(checks, "missing.silence_slot_final_no_borrow", _silence_final)

        # ---- 8) 来源表/标记产物 ----
        def _artifacts() -> str:
            for p in (r.source_csv, r.source_json, r.markers_path, r.report_md,
                      r.manifest.report_dir / "verification.json",
                      r.master_paths["zh"], r.master_paths["en"]):
                if not Path(p).is_file() or Path(p).stat().st_size == 0:
                    raise AssertionError(f"产物缺失或为空: {p}")
            with r.source_csv.open(encoding="utf-8-sig") as f:
                n_rows = sum(1 for _ in csv.DictReader(f))
            if n_rows != len(fx.segs) * len(r.manifest.tracks):
                raise AssertionError(f"来源表行数 {n_rows} != "
                                     f"{len(fx.segs) * len(r.manifest.tracks)}")
            return f"来源表 {n_rows} 行; markers/report/verification/主轨齐全"

        _scenario(checks, "artifacts.source_table_and_markers", _artifacts)
        report.artifacts["rich_video"] = str(r.video_out)
        report.artifacts["rich_report"] = str(r.report_md)

    # ---- 9) 阻断矩阵 ----
    def _expect_blocked(man: Path, codes: set[str], name: str,
                        *, check_video_absent: bool = False) -> None:
        def _fn() -> str:
            try:
                build_project(man, log=_quiet)
            except SelectionBlocked as e:
                got = {i.get("code") for i in e.issues}
                missing = codes - got
                if missing:
                    raise AssertionError(f"阻断 codes={got}, 缺少期望 {codes}")
                detail = f"正确阻断, codes={sorted(got)}"
                if check_video_absent:
                    m = load_manifest(man)
                    if m.video_out.exists():
                        raise AssertionError(f"stop 策略下不应产出视频: {m.video_out}")
                    if not (m.report_dir / "plan_report.md").is_file():
                        raise AssertionError("阻断时应写出 plan_report.md")
                    detail += f"; 视频未产出; 报告已写出: {m.report_dir/'plan_report.md'}"
                return detail
            raise AssertionError("预期 SelectionBlocked 但构建成功")

        _scenario(checks, name, _fn)

    _expect_blocked(man_blocked, {"ambiguous_candidates", "untagged_requires_pick"},
                    "block.auto_ambiguity_and_untagged")
    _expect_blocked(man_stop, {"missing_track"}, "block.missing_stop",
                    check_video_absent=True)
    _expect_blocked(man_cross, {"language_mismatch"}, "block.explicit_language_mismatch")

    # ---- 10) 顺序不变性: 两种流顺序自动归并, 输出序列一致 ----
    order_results: dict[str, Any] = {}
    for op in (order_a, order_b):
        def _build_order(op=op) -> str:
            r = build_project(op.manifest, log=_quiet)
            order_results[op.variant] = r
            if not r.verification.ok:
                raise AssertionError("order 构建读回失败")
            return f"{op.variant} 构建成功: {r.video_out.name}"

        _scenario(checks, f"order.build_{op.variant}", _build_order)

    if len(order_results) == 2:
        seqs: dict[str, dict[str, list[float]]] = {}
        for op in (order_a, order_b):
            r = order_results[op.variant]
            markers = json.loads(r.markers_path.read_text(encoding="utf-8"))
            cuts = {c["segment_id"]: c for c in markers["cuts"]}
            seqs[op.variant] = {}
            for tid, freqs in (("zh", op.zh_freqs), ("en", op.en_freqs)):
                events = [
                    ToneEvent(id=f"{sid}/{tid}", freq=freqs[i],
                              expected=cuts[sid]["start_sec"] + 0.25)
                    for i, sid in enumerate(op.seg_ids)
                ]
                rep = verify_timeline(r.master_paths[tid], events,
                                       time_tol=0.05, rms_thresh=0.05)
                max_d, _ = _drift_summary(rep)
                if not rep["all_ok"] or max_d > 0.04:
                    raise AssertionError(
                        f"order/{op.variant}/{tid} 核对失败 all_ok={rep['all_ok']} "
                        f"maxdrift={max_d}; matches={rep['matches']}")
                bursts = analyze_bursts(r.master_paths[tid], ALL_CODEBOOK)
                seq = [round(float(b.freq), 1) for b in sorted(bursts, key=lambda b: b.onset)]
                expected_seq = [round(f, 1) for f in freqs]
                if seq != expected_seq:
                    raise AssertionError(f"{op.variant}/{tid} 频率序列 {seq} != {expected_seq}")
                seqs[op.variant][tid] = seq

        def _invariant() -> str:
            for tid in ("zh", "en"):
                if seqs["mixed"][tid] != seqs["swapped"][tid]:
                    raise AssertionError(
                        f"{tid} 轨在两种流顺序下输出序列不同: "
                        f"{seqs['mixed'][tid]} vs {seqs['swapped'][tid]}")
            return ("两种相反流顺序下 zh/en 输出频率序列完全一致: "
                    f"zh={seqs['mixed']['zh']}, en={seqs['mixed']['en']}")

        _scenario(checks, "order.invariant_across_stream_order", _invariant)

    # ---- 11) CLI 接线 ----
    def _cli() -> str:
        rc_ok = cli_mod.main(["plan", "-m", str(man_silence)])
        rc_bad = cli_mod.main(["plan", "-m", str(man_blocked)])
        if rc_ok != 0 or rc_bad != 2:
            raise AssertionError(f"CLI plan 退出码 happy={rc_ok}(期望0) blocked={rc_bad}(期望2)")
        return f"plan 成功路径退出 0, 阻断路径退出 2"

    _scenario(checks, "cli.plan_exit_codes", _cli)

    # ---- 12) 默认轨可以是任意输出序(这里把 en 设为默认, zh 非默认) ----
    swap_data = rich_manifest_dict(
        fx, policy="silence", picks_mode="explicit",
        project="rich-default-swap", out_dir="delivery_default_swap")
    for t in swap_data["tracks"]:
        t["default"] = (t["id"] == "en")
    man_swap = write_manifest(rich_root / "manifest.default-swap.json", swap_data)

    def _default_swap() -> str:
        from .ffmpeg_tools import probe as ffprobe_probe
        rs = build_project(man_swap, log=_quiet)
        if not rs.verification.ok:
            raise AssertionError("默认轨互换后读回验证失败")
        defaults = [k for k, s in enumerate(ffprobe_probe(rs.video_out).audio_streams)
                    if s.is_default_disposition]
        if defaults != [1]:
            raise AssertionError(f"期望仅输出序 1(en) 为 default, 实测 {defaults}")
        return "清单指定 en(输出序1) 为默认轨; 读回 default 标记仅落在 en, zh=0"

    _scenario(checks, "build.default_track_can_be_any_index", _default_swap)

    report.checks = checks
    try:
        write_json_report(workdir / "selftest_report.json", report.to_dict())
    except Exception:  # noqa: BLE001
        pass
    return report


def write_json_report(path: Path, obj: dict[str, Any]) -> None:
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")


def format_report(report: SelftestReport) -> str:
    lines = ["", "=" * 72, "audio_delivery 自检场景矩阵", "=" * 72]
    for c in report.checks:
        mark = "PASS" if c.ok else "FAIL"
        lines.append(f"[{mark}] {c.name}")
        if c.detail:
            for dl in c.detail.splitlines():
                lines.append(f"       {dl}")
    lines.append("-" * 72)
    passed = sum(1 for c in report.checks if c.ok)
    lines.append(f"合计 {passed}/{len(report.checks)} 项通过; 工作目录: {report.workdir}")
    lines.append("结论: " + ("全部通过 ✅" if report.ok else "存在失败 ❌"))
    lines.append("=" * 72)
    return "\n".join(lines)
