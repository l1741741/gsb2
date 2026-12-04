"""端到端编排：计划 → 分组校准 → 逐张校正 → 产物与报告。"""

from __future__ import annotations

import sys
from dataclasses import asdict as dataclass_asdict
from pathlib import Path

import numpy as np

from . import __version__
from .calibration import build_calibration, check_group_shapes
from .correct import (
    apply_positive,
    block_mean_cv,
    build_negative_outputs,
    correct_negative,
    dn_statistics,
    estimate_group_points,
    to_preview_uint8,
)
from .errors import OverlapError
from .plan import Plan, RunOptions
from .pngcodec import read_gray_png, write_gray_png
from .report import (
    file_record,
    now_iso,
    stem_of,
    unique_name,
    write_problem_maps,
    write_run_manifest,
    write_stats_csv,
)


def _effective_invert(job_invert: bool | None, global_invert: bool) -> bool:
    return global_invert if job_invert is None else bool(job_invert)


def _sample_reliable(c: np.ndarray, problem: np.ndarray,
                     cap: int = 120_000) -> np.ndarray:
    vals = c[~problem]
    n = vals.size
    if n == 0:
        return vals.reshape(-1)
    if n <= cap:
        return vals.reshape(-1)
    idx = np.linspace(0, n - 1, cap).astype(np.int64)
    return vals[idx]


def run_pipeline(plan: Plan, opts: RunOptions,
                 command_args: list[str] | None = None) -> dict:
    out_dir = Path(opts.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    # ---- 1. 分组尺寸校验 + 构建校准主图 ----
    calibrations = {}
    group_job_ids: dict[str, list[int]] = {}
    for idx, job in enumerate(plan.jobs):
        group_job_ids.setdefault(job.group, []).append(idx)

    for gname, group in plan.groups.items():
        idxs = group_job_ids.get(gname, [])
        if not idxs:
            continue  # 清单里定义了但没有底片使用的组
        sources = [plan.jobs[i].source for i in idxs]
        shape = check_group_shapes(gname, group.dark, group.light, sources)
        calibrations[gname] = build_calibration(
            gname, group.dark, group.light, shape, opts
        )

    # ---- 2. 决定每组是否需要反相，并计算整组共用黑白点（第一遍） ----
    need_points: dict[str, bool] = {}
    for gname, idxs in group_job_ids.items():
        need_points[gname] = any(
            _effective_invert(plan.jobs[i].invert, opts.invert) for i in idxs
        )

    points_by_group = {}
    for gname, needed in need_points.items():
        if not needed:
            continue
        cal = calibrations[gname]
        samples: list[np.ndarray] = []
        bit_depths: set[int] = set()
        for i in group_job_ids[gname]:
            job = plan.jobs[i]
            img_u, bit = read_gray_png(job.source)
            bit_depths.add(bit)
            if img_u.shape != cal.shape:
                from .errors import SizeMismatchError
                raise SizeMismatchError(
                    f"底片 {job.source} 尺寸 {img_u.shape[1]}x{img_u.shape[0]} "
                    f"与校准组 {gname!r} 的 {cal.shape[1]}x{cal.shape[0]} 不一致"
                )
            c, _flags, problem = correct_negative(img_u, bit, cal)
            samples.append(_sample_reliable(c, problem))
        # 同组位深理论上一致（同机翻拍）；强制点 DN 按各图位深分别处理，
        # 百分位模式下归一化域点与位深无关，manifest 记录组内主要位深。
        group_bit = max(bit_depths)
        points_by_group[gname] = estimate_group_points(
            gname, group_bit, samples,
            opts.black_pct, opts.white_pct,
            fixed_neg_black_dn=opts.neg_black_dn,
            fixed_neg_white_dn=opts.neg_white_dn,
        )

    # ---- 3. 预先规划输出文件名并做防覆盖校验 ----
    used_names: set[str] = set()
    planned: list[dict] = []
    for i, job in enumerate(plan.jobs):
        stem = stem_of(job.source)
        rec_names = {
            "corrected": unique_name(used_names, f"{stem}_corrected.png"),
            "problem_map": unique_name(used_names, f"{stem}_problems.png"),
            "mask": unique_name(used_names, f"{stem}_mask.png"),
        }
        if opts.preview:
            rec_names["preview"] = unique_name(
                used_names, f"{stem}_preview.png")
        planned.append(rec_names)

    manifest_name = unique_name(used_names, "correction_manifest.json")
    csv_name = unique_name(used_names, "per_image_stats.csv")

    protected = {p.resolve() for p in plan.all_inputs()}
    if plan.manifest_path is not None:
        protected.add(plan.manifest_path.resolve())

    write_targets = []
    for names in planned:
        for key, fname in names.items():
            write_targets.append(out_dir / fname)
    write_targets.append(out_dir / manifest_name)
    write_targets.append(out_dir / csv_name)

    collisions = [str(p) for p in write_targets if p.resolve() in protected]
    if collisions:
        raise OverlapError(
            "输出路径会覆盖输入原件/清单，已中止（未写出任何文件）：\n  "
            + "\n  ".join(sorted(set(collisions)))
            + "\n请改用其他 --output-dir，或重命名产生冲突的文件。"
        )

    # ---- 4. 第二遍：逐张校正、处置问题像素、反相、写出 ----
    output_records: list[dict] = []
    csv_records: list[dict] = []
    for i, job in enumerate(plan.jobs):
        cal = calibrations[job.group]
        names = planned[i]
        img_u, bit = read_gray_png(job.source)
        if img_u.shape != cal.shape:
            from .errors import SizeMismatchError
            raise SizeMismatchError(
                f"底片 {job.source} 尺寸与校准组 {job.group!r} 不一致"
            )

        c, img_flags, problem = correct_negative(img_u, bit, cal)
        neg_out_u = build_negative_outputs(
            img_u, bit, c, problem,
            policy=opts.problem_policy,
            inpaint_iterations=opts.inpaint_iterations,
        )

        invert_now = _effective_invert(job.invert, opts.invert)
        points = points_by_group.get(job.group) if invert_now else None
        if invert_now:
            if points is None:  # 理论上不会发生
                points = points_by_group[job.group]
            final_u = apply_positive(neg_out_u, bit, points)
        else:
            final_u = neg_out_u

        corrected_path = out_dir / names["corrected"]
        write_gray_png(corrected_path, final_u)

        color_path, mask_path = write_problem_maps(
            out_dir, names["problem_map"], names["mask"], img_flags
        )
        preview_path = None
        if opts.preview:
            prev_u8 = to_preview_uint8(final_u, bit)
            preview_path = out_dir / names["preview"]
            write_gray_png(preview_path, prev_u8)

        from .flags import count_reasons
        mask_counts = count_reasons(img_flags)
        in_stats = dn_statistics(img_u)
        neg_stats = dn_statistics(neg_out_u)
        final_stats = dn_statistics(final_u)
        cv_in = block_mean_cv(img_u)
        cv_after = block_mean_cv(neg_out_u)

        rel = lambda p: str(Path(p).name)  # 产物都在同一输出目录
        record = {
            "index": i,
            "source": str(job.source),
            "source_resolved": str(job.source.resolve()),
            "group": job.group,
            "bit_depth": bit,
            "inverted": invert_now,
            "policy": opts.problem_policy,
            "outputs": {
                "corrected": rel(corrected_path),
                "problem_map": rel(color_path),
                "mask": rel(mask_path),
                **({"preview": rel(preview_path)} if preview_path else {}),
            },
            "mask_counts": mask_counts,
            "stats": {
                "input": in_stats,
                "corrected_negative": neg_stats,
                "final_output": final_stats,
                "block_cv_input": cv_in,
                "block_cv_corrected_negative": cv_after,
            },
            "points": points.to_manifest() if points else None,
        }
        output_records.append(record)
        csv_records.append(record)

    # ---- 5. 运行清单（校准图与原件对应关系、黑白点、参数） ----
    groups_report = {}
    for gname, cal in calibrations.items():
        g = plan.groups[gname]
        groups_report[gname] = {
            "dark_frames": [file_record(p) for p in g.dark],
            "light_frames": [file_record(p) for p in g.light],
            "shape": {"width": cal.shape[1], "height": cal.shape[0]},
            "calibration": {
                "dark_frame_count": cal.dark_count,
                "light_frame_count": cal.light_count,
                "dark_bit_depths": cal.dark_bits,
                "light_bit_depths": cal.light_bits,
                "reference_flat_R": round(cal.reference, 8),
                "flat_floor": round(cal.flat_floor, 8),
                "light_gain_factors": cal.light_gain_factors,
                "mask_counts": cal.mask_counts,
            },
        }

    options_dict = dataclass_asdict(opts)
    options_dict["output_dir"] = str(out_dir.resolve())

    report = {
        "tool": "filmcorrect",
        "version": __version__,
        "created_at": now_iso(),
        "command_args": command_args if command_args is not None else sys.argv[1:],
        "options": options_dict,
        "manifest": str(plan.manifest_path) if plan.manifest_path else None,
        "groups": groups_report,
        "black_white_points": {
            gname: p.to_manifest() for gname, p in points_by_group.items()
        },
        "negatives": output_records,
        "guard": {
            "protected_inputs": [str(p.resolve()) for p in plan.all_inputs()],
            "output_directory": str(out_dir.resolve()),
        },
    }

    manifest_path = out_dir / manifest_name
    csv_path = out_dir / csv_name
    write_run_manifest(manifest_path, report)
    write_stats_csv(csv_path, csv_records)
    report["_manifest_written"] = str(manifest_path)
    report["_csv_written"] = str(csv_path)
    return report
