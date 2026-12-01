"""Frame-accurate planning: edges, conflicts, cue placement and provenance."""

from __future__ import annotations

from .models import CueTask, PlannedCue, PlannedTask, Segment, Silence
from .sheet import Config
from .timecode import frames_to_timecode, time_to_frame


def plan_tasks(config: Config, source_frames: int) -> list[PlannedTask]:
    """Resolve every task to integer sample frames.

    Per-task problems (overlaps, out-of-range cues) are attached to that
    task's ``errors``/``warnings`` so a single bad row never discards work
    already done for the others.
    """
    sr = config.sample_rate
    tasks = sorted(config.tasks, key=lambda t: t.start)

    # Resolve requested boundaries to frames up front.
    framed = [
        {
            "task": t,
            "core_start": time_to_frame(t.start, sr),
            "core_end": time_to_frame(t.end, sr),
            "req_start": time_to_frame(t.start - t.pre_pad, sr),
            "req_end": time_to_frame(t.end + t.post_pad, sr),
        }
        for t in tasks
    ]
    overlap_pairs = _resolve_overlaps(framed, config)

    # Map every cue to the task that owns it, for leakage warnings.
    cue_owner: dict[str, str] = {}
    for entry in framed:
        for cue in entry["task"].cues:
            cue_owner[f"{entry['task'].id}:{cue.id}"] = entry["task"].id

    planned: list[PlannedTask] = []
    for entry in framed:
        task: CueTask = entry["task"]
        warnings: list[str] = list(entry.get("warnings", []))
        errors: list[str] = list(entry.get("errors", []))
        req_start, req_end = entry["req_start"], entry["req_end"]
        core_start, core_end = entry["core_start"], entry["core_end"]

        parts: list[Segment | Silence] = []
        orig_req_start = req_start  # global frame represented by local frame 0
        requested_length = req_end - req_start
        head_trim = 0
        tail_trim = 0
        # ---- head edge: before frame 0 of the decoded source -------------
        head_silence = 0
        if req_start < 0:
            if config.edge_mode == "pad":
                head_silence = -req_start
                req_start = 0
                warnings.append(
                    f"head margin crossed source start; padded {head_silence} "
                    f"frames ({head_silence / sr:.3f}s) of silence"
                )
            else:  # clamp: cut the margin
                clamped = req_start
                head_trim = -clamped
                req_start = 0
                if clamped < core_start:
                    warnings.append(
                        f"clamped head margin: dropped {head_trim} "
                        "requested frames before source start"
                    )

        # ---- tail edge: past the last source frame -----------------------
        tail_silence = 0
        if req_end > source_frames:
            if config.edge_mode == "pad":
                tail_silence = req_end - source_frames
                req_end = source_frames
                warnings.append(
                    f"tail margin crossed source end; padded {tail_silence} "
                    f"frames ({tail_silence / sr:.3f}s) of silence"
                )
            else:
                tail_trim = req_end - source_frames
                req_end = source_frames
                warnings.append(
                    f"clamped tail margin: dropped {tail_trim} requested frames "
                    f"past source end ({frames_to_timecode(source_frames, sr)})"
                )

        if req_end <= req_start:
            errors.append(
                "resolved segment is empty after edge handling "
                f"(frames {req_start}..{req_end})"
            )

        # Requested length is preserved under pad (silence fills the gap);
        # clamp removes the overshoot instead.
        output_frames = requested_length - head_trim - tail_trim
        if config.edge_mode == "clamp":
            # Local frame 0 is source frame 0; margin overshoot was cut.
            global_start = 0
        else:
            global_start = orig_req_start  # may be negative when head-padded
        cursor = 0
        if head_silence:
            parts.append(Silence("silence", "head_pad", 0, head_silence))
            cursor = head_silence
        if req_end > req_start:
            parts.append(
                Segment(
                    "source",
                    cursor,
                    cursor + (req_end - req_start),
                    req_start,
                    req_end,
                )
            )
            cursor += req_end - req_start
        if tail_silence:
            parts.append(Silence("silence", "tail_pad", cursor, cursor + tail_silence))

        # ---- cues: local/global placement --------------------------------
        planned_cues: list[PlannedCue] = []
        for cue in task.cues:
            g_frame = time_to_frame(cue.time, sr)
            local_frame = g_frame - global_start
            duration_frames = time_to_frame(cue.duration, sr)
            cue_warnings: list[str] = []
            if local_frame < 0 or local_frame >= output_frames:
                errors.append(
                    f"cue {cue.id} at {frames_to_timecode(g_frame, sr)} falls "
                    f"outside this track (local frame {local_frame}, track "
                    f"length {output_frames})"
                )
            inside = req_start <= g_frame < req_end
            if not inside:
                if g_frame < req_start:
                    zone = "head padding" if g_frame >= global_start else "outside"
                else:
                    zone = "tail padding" if g_frame < global_start + output_frames else "outside"
                cue_warnings.append(
                    f"cue {cue.id} lands in {zone} (no source audio underneath)"
                )
            planned_cues.append(
                PlannedCue(
                    id=cue.id,
                    global_frame=g_frame,
                    local_frame=local_frame,
                    frequency=cue.frequency,
                    duration_frames=max(duration_frames, 1),
                    gain_db=cue.gain_db,
                    channels=cue.channels,
                    inside_source=inside,
                    warnings=cue_warnings,
                )
            )

        # ---- leakage: other tasks' cues inside our real source span ------
        for other in framed:
            if other["task"].id == task.id:
                continue
            for cue in other["task"].cues:
                g_frame = time_to_frame(cue.time, sr)
                if req_start <= g_frame < req_end:
                    warnings.append(
                        f"cue {cue.id} of task {other['task'].id} at "
                        f"{frames_to_timecode(g_frame, sr)} lies inside this "
                        "track's source span; it is NOT mixed in (cues are "
                        "generated per track only)"
                    )

        # ---- overlapping generated tones on the same track ---------------
        ordered = sorted(planned_cues, key=lambda c: c.local_frame)
        for prev, nxt in zip(ordered, ordered[1:]):
            if nxt.local_frame < prev.local_frame + prev.duration_frames:
                msg = (
                    f"cues {prev.id} and {nxt.id} overlap on this track "
                    f"(frames {nxt.local_frame} < "
                    f"{prev.local_frame + prev.duration_frames})"
                )
                warnings.append(msg)
                nxt.warnings.append(msg)

        planned.append(
            PlannedTask(
                task=task,
                output_frame_count=output_frames,
                global_start_frame=global_start,
                parts=parts,
                cues=planned_cues,
                warnings=warnings,
                errors=errors,
            )
        )

    # Surface hard overlap errors last, still per task.
    for task_id, message in overlap_pairs:
        for plan in planned:
            if plan.task.id == task_id:
                plan.errors.append(message)
    return planned


def _resolve_overlaps(framed: list[dict], config: Config) -> list[tuple[str, str]]:
    """Mutate ``framed`` boundaries for adjacent overlaps; return hard errors."""
    hard_errors: list[tuple[str, str]] = []
    for left, right in zip(framed, framed[1:]):
        l_end, r_start = left["req_end"], right["req_start"]
        if l_end <= r_start:
            continue
        if config.conflict_mode == "error":
            msg = (
                "overlap with neighboring task: requested spans intersect at "
                f"frames {r_start}..{l_end}; set conflict_mode=trim to split "
                "at the midpoint instead"
            )
            hard_errors.append((left["task"].id, msg))
            hard_errors.append((right["task"].id, msg))
            continue

        midpoint = (l_end + r_start) // 2
        old_left_end = left["req_end"]
        old_right_start = right["req_start"]
        left["req_end"] = midpoint
        right["req_start"] = midpoint
        left.setdefault("warnings", []).append(
            f"conflict trim: end moved {old_left_end - midpoint} frames inward "
            f"to midpoint {frames_to_timecode(midpoint, config.sample_rate)}"
        )
        right.setdefault("warnings", []).append(
            f"conflict trim: start moved {midpoint - old_right_start} frames "
            f"inward to midpoint {frames_to_timecode(midpoint, config.sample_rate)}"
        )
        if midpoint < left["core_end"]:
            left["warnings"].append(
                "conflict trim cut into this task's practice interval "
                f"(core ends frame {left['core_end']})"
            )
        if midpoint > right["core_start"]:
            right["warnings"].append(
                "conflict trim cut into this task's practice interval "
                f"(core starts frame {right['core_start']})"
            )
    return hard_errors
