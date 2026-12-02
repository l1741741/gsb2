"""批处理编排：逐条构建、校验、原子落盘、断点续跑与清单输出。

可靠性设计（对应需求 4）：

- 每条任务先写到 ``tracks/<id>.wav.part``，通过参数/回读/提示音检测后
  才原子替换为 ``tracks/<id>.wav``；失败只留下 failed 状态，不动旧成品。
- ``state.json`` 记录每条的状态、校验和与提示音位置；默认运行只补做
  未通过/签名过期的条目，已 validated 且校验和一致的结果保留。
- ``build --only <id>`` 只重做指定条；``--retry-failed`` 重做失败条。
- 每条处理完立即落盘 state 与 manifest，中途 Ctrl-C / 报错后可续跑。
"""

from __future__ import annotations

import csv
import hashlib
import json
import os
import shutil
import traceback
from array import array
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

from . import audio, cues
from .config import Config
from .errors import CuePackError, ItemBuildError, TableError
from .model import Row, load_rows
from .planner import RowPlan, plan_rows
from .timeutil import fmt_sec, to_samples

STATE_VERSION = 1
MANIFEST_COLUMNS = [
    "id", "name", "enabled", "status", "output_wav", "sha256",
    "duration_sec", "sample_rate", "channels",
    "film_duration_sec",
    "requested_src_in_sec", "requested_src_out_sec",
    "actual_src_in_sec", "actual_src_out_sec",
    "actual_src_in_sample", "actual_src_out_sample",
    "output_frames",
    "silence_before_sec", "silence_after_sec",
    "trimmed_before_sec", "trimmed_after_sec",
    "edge_notes", "cue_count", "cue_events_json",
    "primary_cue_local_sec", "primary_cue_film_sec",
    "error_code", "error", "built_at",
]


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def sha256_file(path: Path, chunk: int = 1 << 20) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            block = fh.read(chunk)
            if not block:
                break
            h.update(block)
    return h.hexdigest()


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def compute_signature(cfg: Config, table_text: str, probe: audio.ProbeInfo) -> str:
    payload = {
        "version": STATE_VERSION,
        "config": cfg.signature_payload(),
        "table_sha256": sha256_text(table_text),
        "video": {
            "path": str(probe.path),
            "size": probe.path.stat().st_size if probe.path.exists() else None,
            "mtime_ns": probe.path.stat().st_mtime_ns if probe.path.exists() else None,
            "duration": probe.duration,
            "channels": probe.channels,
            "sample_rate": probe.sample_rate,
        },
    }
    return sha256_text(json.dumps(payload, sort_keys=True, ensure_ascii=False))


# ---------------------------------------------------------------- state

class StateStore:
    def __init__(self, path: Path):
        self.path = path
        self.data: dict[str, Any] = {"version": STATE_VERSION, "items": {}}
        self._load()

    def _load(self) -> None:
        if self.path.is_file():
            try:
                data = json.loads(self.path.read_text(encoding="utf-8"))
                if isinstance(data, dict) and isinstance(data.get("items"), dict):
                    self.data = data
            except (json.JSONDecodeError, OSError):
                # 状态损坏不致命：备份后从头开始，但已生成的 WAV 会被重新校验/覆盖
                backup = self.path.with_suffix(".json.corrupt")
                try:
                    shutil.copy2(self.path, backup)
                except OSError:
                    pass

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(self.path.name + ".tmp")
        tmp.write_text(json.dumps(self.data, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, self.path)

    def get(self, item_id: str) -> dict[str, Any]:
        return self.data["items"].get(item_id, {})

    def upsert(self, item_id: str, record: dict[str, Any]) -> None:
        old = self.data["items"].get(item_id, {})
        attempts = int(old.get("attempts", 0)) + 1
        record = {"attempts": attempts, **record}
        self.data["items"][item_id] = record
        self.save()


# ---------------------------------------------------------------- manifest

def cue_records_for_manifest(cue_results: list[dict]) -> list[dict]:
    return cue_results


def manifest_row(
    row: Row,
    plan: Optional[RowPlan],
    status: str,
    state_item: dict[str, Any],
    film_duration: float,
    sample_rate: int,
) -> dict[str, Any]:
    cue_results = state_item.get("cue_events", []) if state_item else []
    primary = cue_results[0] if cue_results else None
    rec = {col: "" for col in MANIFEST_COLUMNS}
    rec.update({
        "id": row.id,
        "name": row.name,
        "enabled": "true" if row.enabled else "false",
        "status": status,
        "output_wav": state_item.get("wav", "") if state_item else f"tracks/{row.id}.wav",
        "sha256": state_item.get("sha256", "") if state_item else "",
        "duration_sec": fmt_sec(state_item["duration_sec"], 3) if state_item and state_item.get("duration_sec") is not None else "",
        "sample_rate": state_item.get("sample_rate", sample_rate) if state_item else sample_rate,
        "channels": state_item.get("channels", "") if state_item else "",
        "film_duration_sec": fmt_sec(film_duration, 3),
        "cue_count": len(cue_results),
        "cue_events_json": json.dumps(cue_results, ensure_ascii=False) if cue_results else "",
        "primary_cue_local_sec": fmt_sec(primary["local_sec"], 3) if primary and primary.get("local_sec") is not None else "",
        "primary_cue_film_sec": fmt_sec(primary["film_sec"], 3) if primary and primary.get("film_sec") is not None else "",
        "error_code": state_item.get("error_code", "") if state_item else "",
        "error": state_item.get("error", "") if state_item else "",
        "built_at": state_item.get("built_at", "") if state_item else "",
    })
    if plan is not None:
        rec.update({
            "requested_src_in_sec": fmt_sec(plan.ideal_in_sec, 6),
            "requested_src_out_sec": fmt_sec(plan.ideal_out_sec, 6),
            "actual_src_in_sec": fmt_sec(plan.src_in_sec, 6),
            "actual_src_out_sec": fmt_sec(plan.src_out_sec, 6),
            "actual_src_in_sample": plan.src_in_sample,
            "actual_src_out_sample": plan.src_out_sample,
            "output_frames": plan.out_frames,
            "silence_before_sec": fmt_sec(plan.silence_before_frames / sample_rate, 6),
            "silence_after_sec": fmt_sec(plan.silence_after_frames / sample_rate, 6),
            "trimmed_before_sec": fmt_sec(plan.trimmed_before_frames / sample_rate, 6),
            "trimmed_after_sec": fmt_sec(plan.trimmed_after_frames / sample_rate, 6),
            "edge_notes": "; ".join(plan.edge_notes),
        })
    return rec


def write_manifest(cfg: Config, rows: list[Row], plans_by_id: dict[str, RowPlan],
                   state: StateStore, film_duration: float,
                   live_status: Optional[dict[str, str]] = None) -> None:
    cfg.out_path.mkdir(parents=True, exist_ok=True)
    live_status = live_status or {}
    records: list[dict[str, Any]] = []
    for row in rows:
        plan = plans_by_id.get(row.id)
        item = state.get(row.id)
        if not row.enabled:
            status = "skipped"
        elif row.id in live_status:
            status = live_status[row.id]
        elif item.get("status") == "validated":
            status = "validated"
        elif item.get("status") == "failed":
            status = "failed"
        elif plan is not None and not plan.ok:
            status = "plan-conflict"
        else:
            status = "pending"
        records.append(
            manifest_row(row, plan, status, item, film_duration, cfg.sample_rate)
        )

    csv_path = cfg.manifest_csv_path
    tmp_csv = csv_path.with_name(csv_path.name + ".tmp")
    with tmp_csv.open("w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=MANIFEST_COLUMNS)
        writer.writeheader()
        writer.writerows(records)
    os.replace(tmp_csv, csv_path)

    json_path = cfg.manifest_json_path
    tmp_json = json_path.with_name(json_path.name + ".tmp")
    json_payload = {
        "generated_at": now_iso(),
        "tool": "cuepack",
        "film_duration_sec": film_duration,
        "config": cfg.signature_payload(),
        "items": records,
    }
    tmp_json.write_text(json.dumps(json_payload, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp_json, json_path)

    write_cue_timeline(cfg, rows, plans_by_id, state)


def write_cue_timeline(cfg: Config, rows: list[Row],
                       plans_by_id: dict[str, RowPlan], state: StateStore) -> Path:
    """逐提示音事件输出一张时间对照表：成品局部时间 ↔ 全片时间。

    已构建条目使用 state 中带检测主频的记录；尚未构建的条目使用规划映射。
    """
    path = cfg.out_path / "cue_timeline.csv"
    columns = ["id", "cue_id", "status", "spec", "at_expr",
               "local_sec", "local_sample", "film_sec", "film_sample", "detect_freq",
               "output_wav"]
    tmp = path.with_name(path.name + ".tmp")
    with tmp.open("w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=columns)
        writer.writeheader()
        for row in rows:
            item = state.get(row.id)
            status = item.get("status", "") if item else ""
            wav = item.get("wav", f"tracks/{row.id}.wav")
            recorded = item.get("cue_events", []) if item else []
            if recorded:
                for ev in recorded:
                    writer.writerow({
                        "id": row.id, "cue_id": ev.get("cue_id", ""),
                        "status": status or "validated",
                        "spec": ev.get("spec", ""), "at_expr": ev.get("at_expr", ""),
                        "local_sec": ev.get("local_sec", ""),
                        "local_sample": ev.get("local_sample", ""),
                        "film_sec": ev.get("film_sec", ""),
                        "film_sample": ev.get("film_sample", ""),
                        "detect_freq": ev.get("detect_freq", ""),
                        "output_wav": wav,
                    })
                continue
            plan = plans_by_id.get(row.id)
            if plan is None:
                continue
            for cp in plan.cue_plans:
                writer.writerow({
                    "id": row.id, "cue_id": cp.cue_id,
                    "status": status or ("planned" if plan.ok else "plan-conflict"),
                    "spec": cp.spec_raw, "at_expr": cp.at_expr,
                    "local_sec": (f"{cp.local_time:.6f}" if cp.local_time is not None else ""),
                    "local_sample": cp.local_sample if cp.local_sample is not None else "",
                    "film_sec": f"{cp.film_time:.6f}",
                    "film_sample": cp.film_sample,
                    "detect_freq": "",
                    "output_wav": wav,
                })
    os.replace(tmp, path)
    return path


def write_plan_json(cfg: Config, plans: list[RowPlan]) -> None:
    cfg.out_path.mkdir(parents=True, exist_ok=True)
    payload = {"generated_at": now_iso(), "sample_rate": cfg.sample_rate,
               "adjacency_policy": cfg.adjacency_policy,
               "edge_policy": cfg.edge_policy,
               "plans": [p.to_dict() for p in plans]}
    tmp = cfg.plan_path.with_name(cfg.plan_path.name + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, cfg.plan_path)


# ---------------------------------------------------------------- 单条构建

@dataclass
class BuildOutcome:
    item_id: str
    ok: bool
    record: dict[str, Any]
    message: str = ""


def build_one(
    cfg: Config,
    row: Row,
    plan: RowPlan,
    probe: audio.ProbeInfo,
    signature: str,
    ff: str,
) -> BuildOutcome:
    sr = cfg.sample_rate
    ch = cfg.output_channels(probe.channels)
    tracks_dir = cfg.tracks_dir
    tracks_dir.mkdir(parents=True, exist_ok=True)
    final_wav = tracks_dir / f"{row.id}.wav"
    part_wav = tracks_dir / f"{row.id}.wav.part"

    warnings_list: list[str] = []
    try:
        # 1) 抽取实际源段（ffmpeg 解码到目标网格）
        raw = audio.extract_window_raw(
            cfg.video_path, plan.src_in_sec, plan.src_out_sec, sr, ch, ff
        )
        want_frames = plan.src_out_sample - plan.src_in_sample
        if want_frames <= 0:
            raise ItemBuildError(row.id, "规划源段长度为 0", code="empty-source")
        src = array("h", [0]) * (want_frames * ch)
        got_frames = len(raw) // ch
        copy_frames = min(got_frames, want_frames)
        if copy_frames > 0:
            src[: copy_frames * ch] = raw[: copy_frames * ch]
        if got_frames < want_frames:
            warnings_list.append(
                f"ffmpeg 返回 {got_frames} 帧，少于规划 {want_frames} 帧，尾部补零"
            )
        elif got_frames > want_frames:
            warnings_list.append(
                f"ffmpeg 返回 {got_frames} 帧，多于规划 {want_frames} 帧，已按样本网格截断"
            )

        # 2) 组装成品缓冲：静音画布 + 源段放置
        track = array("h", [0]) * (plan.out_frames * ch)
        off = plan.src_place_offset
        track[off * ch : off * ch + want_frames * ch] = src

        # 3) 解析并预渲染所有提示音，先做落点/冲突校验
        table_dir = cfg.table_path.parent if cfg.table_path else Path.cwd()
        payloads: list[tuple[object, cues.CuePayload]] = []
        placements: list[tuple[str, int, int]] = []
        cue_records: list[dict[str, Any]] = []
        for cp in plan.cue_plans:
            if cp.local_sample is None:
                raise ItemBuildError(
                    row.id,
                    f"提示音 {cp.cue_id}（位置 {cp.at_expr} = 全片 {cp.film_time:.3f}s）"
                    f"落在被裁切或未纳入的区域；请把 edge/adjacency 策略改为 pad、"
                    f"调整提示位置或加大余量",
                    code="cue-out-of-range",
                )
            try:
                sound = cues.parse_cue_spec(cp.spec_raw, table_dir, cfg.cue)
                payload = cues.prepare_payload(sound, sr, ch, ff)
            except ValueError as exc:
                raise ItemBuildError(row.id, f"提示音规格无效: {exc}", code="bad-cue-spec") from exc
            except CuePackError as exc:
                raise ItemBuildError(row.id, str(exc), code="cue-decode-failed") from exc

            if cp.local_sample + payload.span_frames > plan.out_frames:
                raise ItemBuildError(
                    row.id,
                    f"提示音 {cp.cue_id} 超出成品轨末尾：起点样本 {cp.local_sample} + "
                    f"跨度 {payload.span_frames} > 成品 {plan.out_frames}；"
                    f"请后移提示点、缩短提示音或增加后余量/pad",
                    code="cue-overflow",
                )
            placements.append((cp.cue_id, cp.local_sample, payload.span_frames))
            payloads.append((cp, payload))
            cue_records.append({
                "cue_id": cp.cue_id,
                "spec": cp.spec_raw,
                "at_expr": cp.at_expr,
                "local_sample": cp.local_sample,
                "local_sec": round(cp.local_sample / sr, 6),
                "film_sample": cp.film_sample,
                "film_sec": round(cp.film_time, 6),
                "span_samples": payload.span_frames,
                "detect_freq": payload.detect_freq,
            })

        cues.check_cue_conflicts(placements, cfg.cue_overlap)

        # 4) 混音
        for cp, payload in payloads:
            cues.mix_payload(track, ch, cp.local_sample, payload)

        # 5) 写临时 WAV
        audio.write_wav(part_wav, sr, ch, track)

        # 6) 校验：头参数 + 回读逐样本一致 + 提示音可检测
        rb_sr, rb_ch, rb_samples = audio.read_wav(part_wav)
        if (rb_sr, rb_ch) != (sr, ch):
            raise ItemBuildError(
                row.id, f"WAV 参数回读不符: {(rb_sr, rb_ch)} != {(sr, ch)}",
                code="validate-params",
            )
        if len(rb_samples) != len(track):
            raise ItemBuildError(
                row.id,
                f"WAV 样本数回读不符: {len(rb_samples)} != {len(track)}",
                code="validate-length",
            )
        if list(rb_samples) != list(track):
            raise ItemBuildError(row.id, "WAV 回读样本与构建缓冲不一致", code="validate-roundtrip")

        for rec in cue_records:
            freq = rec["detect_freq"]
            if not freq or freq <= 0:
                continue
            hit, ratio, level = audio.tone_present(
                rb_samples, ch, sr, float(freq),
                rec["local_sample"], rec["span_samples"],
            )
            if not hit:
                raise ItemBuildError(
                    row.id,
                    f"校验未在局部 {rec['local_sec']:.3f}s 处检测到提示音 "
                    f"{rec['cue_id']}（freq≈{freq}Hz, 比值 {ratio:.2f}, 电平 {level:.0f}）",
                    code="validate-cue-missing",
                )

        # 7) 原子替换成品并计算校验和
        os.replace(part_wav, final_wav)
        digest = sha256_file(final_wav)
        record = {
            "status": "validated",
            "wav": str(final_wav.relative_to(cfg.out_path)) if _is_relative(final_wav, cfg.out_path)
            else str(final_wav),
            "sha256": digest,
            "frames": plan.out_frames,
            "duration_sec": round(plan.out_frames / sr, 6),
            "sample_rate": sr,
            "channels": ch,
            "signature": signature,
            "built_at": now_iso(),
            "cue_events": cue_records,
            "warnings": warnings_list,
            "error": None,
            "error_code": None,
        }
        msg = (
            f"OK {row.id} -> {record['wav']} "
            f"({record['duration_sec']:.3f}s, {ch}ch/{sr}Hz, {len(cue_records)} cue)"
        )
        return BuildOutcome(row.id, True, record, msg)
    except ItemBuildError as exc:
        _cleanup_part(part_wav)
        record = {
            "status": "failed",
            "wav": state_wav_for(cfg, row.id),
            "sha256": "",
            "signature": signature,
            "built_at": now_iso(),
            "error": str(exc),
            "error_code": exc.code,
            "cue_events": [],
        }
        return BuildOutcome(row.id, False, record, f"FAIL {row.id}: {exc.code}: {exc}")
    except Exception as exc:  # noqa: BLE001 - 单条隔离，任何意外都不能拖垮整批
        _cleanup_part(part_wav)
        tb = traceback.format_exc(limit=3)
        record = {
            "status": "failed",
            "wav": state_wav_for(cfg, row.id),
            "sha256": "",
            "signature": signature,
            "built_at": now_iso(),
            "error": f"{type(exc).__name__}: {exc}\n{tb}",
            "error_code": "unexpected-error",
            "cue_events": [],
        }
        return BuildOutcome(row.id, False, record, f"FAIL {row.id}: unexpected: {exc}")


def _is_relative(path: Path, base: Path) -> bool:
    try:
        path.relative_to(base)
        return True
    except ValueError:
        return False


def state_wav_for(cfg: Config, item_id: str) -> str:
    rel = f"tracks/{item_id}.wav"
    return rel


def _cleanup_part(part_wav: Path) -> None:
    try:
        if part_wav.exists():
            part_wav.unlink()
    except OSError:
        pass


# ---------------------------------------------------------------- 批量入口

@dataclass
class BuildReport:
    total_rows: int
    targets: list[str]
    built: list[str]
    reused: list[str]
    failed: list[dict[str, str]]
    skipped: list[str]
    out_dir: Path

    @property
    def ok(self) -> bool:
        return not self.failed


def _fresh_validated(store: StateStore, row: Row, signature: str, cfg: Config) -> bool:
    item = store.get(row.id)
    if item.get("status") != "validated" or item.get("signature") != signature:
        return False
    wav_rel = item.get("wav")
    if not wav_rel:
        return False
    wav_path = cfg.out_path / wav_rel
    if not wav_path.is_file():
        return False
    try:
        return sha256_file(wav_path) == item.get("sha256")
    except OSError:
        return False


def run_build(
    cfg: Config,
    *,
    only: Optional[list[str]] = None,
    retry_failed: bool = False,
    force: bool = False,
    log=print,
) -> BuildReport:
    if cfg.video_path is None or cfg.table_path is None:
        raise CuePackError("需要通过配置文件或命令行指定 --video 与 --table")
    if not cfg.video_path.is_file():
        raise CuePackError(f"输入视频不存在: {cfg.video_path}")
    if not cfg.table_path.is_file():
        raise TableError(f"提示区间表不存在: {cfg.table_path}")

    ff, fp = audio.ensure_tools(cfg.ffmpeg_bin, cfg.ffprobe_bin)
    probe = audio.probe_media(cfg.video_path, fp)
    table_text = cfg.table_path.read_text(encoding="utf-8-sig")
    rows = load_rows(cfg.table_path, cfg.default_pad_before, cfg.default_pad_after)
    signature = compute_signature(cfg, table_text, probe)

    plans = plan_rows(rows, probe.duration, cfg)
    plans_by_id = {p.id: p for p in plans}
    write_plan_json(cfg, plans)

    cfg.out_path.mkdir(parents=True, exist_ok=True)
    store = StateStore(cfg.state_path)

    all_ids = [r.id for r in rows]
    if only:
        unknown = [i for i in only if i not in plans_by_id]
        if unknown:
            raise CuePackError(f"--only 指定的 id 不在表中: {', '.join(unknown)}；表内 id: {', '.join(all_ids)}")
        target_ids = list(dict.fromkeys(only))
        mode = "only"
    elif force:
        target_ids = [r.id for r in rows if r.enabled]
        mode = "force"
    elif retry_failed:
        target_ids = [r.id for r in rows if r.enabled and store.get(r.id).get("status") == "failed"]
        mode = "retry-failed"
    else:
        target_ids = [
            r.id for r in rows
            if r.enabled and not _fresh_validated(store, r, signature, cfg)
        ]
        mode = "resume"

    enabled_ids = {r.id for r in rows if r.enabled}
    skipped = [r.id for r in rows if not r.enabled]
    reused = [
        r.id for r in rows
        if r.enabled and r.id not in target_ids and _fresh_validated(store, r, signature, cfg)
    ]

    log(f"cuepack: 视频 {probe.path.name} 时长 {probe.duration:.3f}s "
        f"音频 {probe.channels}ch/{probe.sample_rate}Hz；表 {len(rows)} 条；"
        f"模式={mode}，本次处理 {len(target_ids)} 条，复用已校验 {len(reused)} 条")

    report = BuildReport(
        total_rows=len(rows), targets=target_ids, built=[], reused=reused,
        failed=[], skipped=skipped, out_dir=cfg.out_path,
    )
    live_status: dict[str, str] = {}

    for row in rows:
        if row.id not in target_ids:
            continue
        plan = plans_by_id[row.id]
        if not plan.ok:
            record = {
                "status": "failed",
                "wav": state_wav_for(cfg, row.id),
                "sha256": "",
                "signature": signature,
                "built_at": now_iso(),
                "error": plan.error or plan.error_code,
                "error_code": plan.error_code or "plan-conflict",
                "cue_events": [],
            }
            store.upsert(row.id, record)
            live_status[row.id] = "failed"
            report.failed.append({"id": row.id, "code": record["error_code"],
                                  "error": record["error"] or ""})
            log(f"FAIL {row.id}: {record['error_code']}: {record['error']}")
            write_manifest(cfg, rows, plans_by_id, store, probe.duration, live_status)
            continue

        outcome = build_one(cfg, row, plan, probe, signature, ff)
        store.upsert(row.id, outcome.record)
        live_status[row.id] = outcome.record["status"]
        if outcome.ok:
            report.built.append(row.id)
            log(outcome.message)
        else:
            report.failed.append({"id": row.id, "code": outcome.record["error_code"],
                                  "error": outcome.record["error"]})
            log(outcome.message.split("\n")[0])
        # 每条完成立即刷新清单，保证中断后表格与状态一致
        write_manifest(cfg, rows, plans_by_id, store, probe.duration, live_status)

    write_manifest(cfg, rows, plans_by_id, store, probe.duration, live_status)

    if report.failed:
        log(f"cuepack: 完成 {len(report.built)} 条，失败 {len(report.failed)} 条，"
            f"复用 {len(reused)} 条；可修正后运行 `python3 run.py build --config <cfg> --retry-failed` "
            f"或 `--only <id>` 单独重做")
    else:
        log(f"cuepack: 全部 {len(report.built) + len(reused)} 条就绪；"
            f"清单见 {cfg.manifest_csv_path}")
    return report


# ---------------------------------------------------------------- verify

def run_verify(cfg: Config, log=print) -> tuple[bool, list[dict[str, Any]]]:
    if cfg.video_path is None or cfg.table_path is None:
        raise CuePackError("verify 需要配置文件或 --video/--table/--table")
    ff, fp = audio.ensure_tools(cfg.ffmpeg_bin, cfg.ffprobe_bin)
    probe = audio.probe_media(cfg.video_path, fp)
    rows = load_rows(cfg.table_path, cfg.default_pad_before, cfg.default_pad_after)
    plans = plan_rows(rows, probe.duration, cfg)
    plans_by_id = {p.id: p for p in plans}
    store = StateStore(cfg.state_path)

    results: list[dict[str, Any]] = []
    all_ok = True
    for row in rows:
        item = store.get(row.id)
        plan = plans_by_id.get(row.id)
        entry = {"id": row.id, "ok": False, "problems": []}
        if not row.enabled:
            entry["ok"] = True
            entry["problems"] = ["skipped"]
            results.append(entry)
            continue
        if item.get("status") != "validated":
            entry["problems"].append(f"状态非 validated: {item.get('status')}")
            all_ok = False
            results.append(entry)
            continue
        wav_path = cfg.out_path / item["wav"]
        if not wav_path.is_file():
            entry["problems"].append(f"成品缺失: {wav_path}")
            all_ok = False
            results.append(entry)
            continue
        if sha256_file(wav_path) != item.get("sha256"):
            entry["problems"].append("sha256 与 state 不一致（文件被改动或未原子更新）")
            all_ok = False
        try:
            sr, ch, samples = audio.read_wav(wav_path)
        except Exception as exc:  # noqa: BLE001
            entry["problems"].append(f"WAV 无法读取: {exc}")
            all_ok = False
            results.append(entry)
            continue
        if sr != cfg.sample_rate:
            entry["problems"].append(f"采样率 {sr} != {cfg.sample_rate}")
            all_ok = False
        expected_ch = cfg.output_channels(probe.channels)
        if ch != expected_ch:
            entry["problems"].append(f"声道数 {ch} != {expected_ch}")
            all_ok = False
        if plan is not None and len(samples) // ch != plan.out_frames:
            entry["problems"].append(
                f"帧数 {len(samples) // ch} != 规划 {plan.out_frames}")
            all_ok = False
        for rec in item.get("cue_events", []):
            freq = rec.get("detect_freq")
            if not freq:
                continue
            hit, ratio, level = audio.tone_present(
                samples, ch, sr, float(freq),
                rec["local_sample"], rec.get("span_samples", 1),
            )
            if not hit:
                entry["problems"].append(
                    f"提示音 {rec['cue_id']} 复检失败 (freq={freq}, ratio={ratio:.2f})")
                all_ok = False
        entry["ok"] = not entry["problems"]
        results.append(entry)
        log(f"verify {row.id}: {'OK' if entry['ok'] else 'PROBLEM: ' + '; '.join(entry['problems'])}")
    return all_ok, results
