"""Batch pipeline: decode once, render/verify per task, resume-safe manifest."""

from __future__ import annotations

import traceback
from dataclasses import dataclass
from pathlib import Path

from .models import PlannedTask
from .pcm import FFmpegError, decode_source
from .planner import plan_tasks
from .render import (
    STATUS_FAILED,
    STATUS_SKIPPED,
    STATUS_SUCCESS,
    file_sha256,
    load_manifest,
    render_task,
    save_manifest,
    verify_task,
)
from .reports import write_cues_csv, write_plan_json, write_tracks_csv
from .sheet import Config


@dataclass
class RunSummary:
    total: int
    success: int
    failed: int
    skipped: int
    manifest: Path

    @property
    def ok(self) -> bool:
        return self.failed == 0


def _plan_signature(plan: PlannedTask, config: Config) -> str:
    import hashlib
    import json

    from .reports import plan_to_json

    payload = json.dumps(
        plan_to_json(config, plan), sort_keys=True, ensure_ascii=False
    ).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def run_batch(config: Config, only: set[str] | None = None, force: bool = False) -> RunSummary:
    config.output_dir.mkdir(parents=True, exist_ok=True)
    cache_dir = config.output_dir / ".cache"

    try:
        pcm = decode_source(config.source, cache_dir, config.sample_rate, config.channels)
    except FFmpegError as exc:
        raise

    plans = plan_tasks(config, pcm.frame_count)
    write_plan_json(config, plans)
    write_cues_csv(config, plans)
    manifest = load_manifest(config)
    results: dict = manifest.setdefault("results", {})

    for plan in plans:
        task_id = plan.task.id
        if only is not None and task_id not in only:
            existing_only = results.get(task_id)
            if existing_only and existing_only.get("status") == STATUS_SUCCESS:
                # A previously verified deliverable stays exactly as it was.
                results[task_id] = {**existing_only, "reused": True}
            else:
                results.setdefault(
                    task_id, {"status": "skipped", "reason": "not in --only"}
                )
            continue

        wav_rel = f"wav/{task_id}.wav"
        wav_path = config.output_dir / wav_rel
        signature = _plan_signature(plan, config)
        existing = results.get(task_id)

        # Resume: keep anything that already passed verification and still matches.
        if (
            not force
            and existing
            and existing.get("status") == STATUS_SUCCESS
            and existing.get("plan_signature") == signature
            and wav_path.exists()
        ):
            try:
                recheck = verify_task(config, plan, wav_path)
                if recheck["passed"] and file_sha256(wav_path) == existing.get("sha256"):
                    results[task_id] = {**existing, "status": STATUS_SUCCESS, "reused": True}
                    save_manifest(config, manifest)
                    continue
            except Exception:  # corrupt output -> rebuild
                pass

        if not plan.ok:
            results[task_id] = {
                "status": STATUS_FAILED,
                "stage": "plan",
                "errors": plan.errors,
                "warnings": plan.warnings,
                "plan_signature": signature,
            }
            save_manifest(config, manifest)
            continue

        try:
            render_task(config, pcm, plan)
            checks = verify_task(config, plan, wav_path)
            if not checks["passed"]:
                raise RuntimeError(f"post-render verification failed: {checks}")
            results[task_id] = {
                "status": STATUS_SUCCESS,
                "wav": wav_rel,
                "sha256": file_sha256(wav_path),
                "plan_signature": signature,
                "checks": checks,
                "warnings": plan.warnings,
            }
        except Exception as exc:
            results[task_id] = {
                "status": STATUS_FAILED,
                "stage": "render",
                "error": str(exc),
                "traceback": traceback.format_exc(limit=4),
                "warnings": plan.warnings,
                "plan_signature": signature,
            }
            if wav_path.exists():
                # Never leave an unverified file masquerading as a deliverable.
                wav_path.unlink()
        save_manifest(config, manifest)

    write_tracks_csv(config, plans, results)
    save_manifest(config, manifest)

    counts = {"success": 0, "failed": 0, "skipped": 0}
    for result in results.values():
        status = result.get("status")
        if status in counts:
            counts[status] += 1
    return RunSummary(
        total=len(plans),
        success=counts["success"],
        failed=counts["failed"],
        skipped=counts["skipped"],
        manifest=config.output_dir / "manifest.json",
    )
