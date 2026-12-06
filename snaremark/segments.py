"""按打点导出可重新合用的短 WAV：前导/尾长可配、源边界收缩、近距重叠注明。"""
from __future__ import annotations

from pathlib import Path

import numpy as np

from .detect import DetectionResult
from .wavfile import write_wav


def export_clips(result: DetectionResult, out_dir: str | Path,
                 clips_subdir: str = "clips") -> tuple[list[dict], list[dict]]:
    """为每个 accepted 打点导出一个短 WAV，并回填边界/重叠字段。

    返回 (clip_records, overlap_pairs)。所有边界均为源文件绝对采样号，
    与 CSV、manifest、HTML/查询报告使用同一套坐标。
    """
    out = Path(out_dir)
    clips_dir = out / clips_subdir
    clips_dir.mkdir(parents=True, exist_ok=True)
    audio = result.audio
    sr, n = audio.sample_rate, audio.n_samples
    p = result.params
    lead_req = int(round(p.lead * sr))
    tail_req = int(round(p.tail * sr))

    clips: list[dict] = []
    for c in result.accepted:  # 已按时间排序并分配 H 编号
        o = c.onset_sample
        start = max(0, o - lead_req)
        end = min(n, o + tail_req)
        shortened_start = o - lead_req < 0
        shortened_end = o + tail_req > n
        c.clip_start_sample = start
        c.clip_end_sample = end
        c.shortened_at_start = shortened_start
        c.shortened_at_end = shortened_end
        fname = f"{c.hit_id}_{o:08d}.wav"
        fpath = clips_dir / fname
        write_wav(fpath, audio.pcm[start:end], sr)
        c.clip_file = f"{clips_subdir}/{fname}"

        clips.append({
            "hit_id": c.hit_id,
            "cid": c.cid,
            "file": c.clip_file,
            "abs_path": str(fpath),
            "onset_sample": o,
            "start_sample": start,
            "end_sample": end,
            "n_samples": end - start,
            "start_time_s": start / sr,
            "end_time_s": end / sr,
            "lead_actual_s": (o - start) / sr,
            "tail_actual_s": (end - o) / sr,
            "shortened_at_start": shortened_start,
            "shortened_at_end": shortened_end,
        })

    # 重叠：任意两个打点的导出范围相交即记录；各自仍保留独立 WAV
    overlaps: list[dict] = []
    accepted = result.accepted
    by_id = {c.hit_id: c for c in accepted}
    for i, a in enumerate(accepted):
        for b in accepted[i + 1:]:
            ov_start = max(a.clip_start_sample, b.clip_start_sample)
            ov_end = min(a.clip_end_sample, b.clip_end_sample)
            if ov_end <= ov_start:
                continue
            ov_n = ov_end - ov_start
            detail_a = (f"{b.hit_id}:[{ov_start},{ov_end}]={ov_n}samples")
            detail_b = (f"{a.hit_id}:[{ov_start},{ov_end}]={ov_n}samples")
            a.overlap_with = ";".join(filter(None, [a.overlap_with, b.hit_id]))
            b.overlap_with = ";".join(filter(None, [b.overlap_with, a.hit_id]))
            a.overlap_detail = ";".join(filter(None, [a.overlap_detail, detail_a]))
            b.overlap_detail = ";".join(filter(None, [b.overlap_detail, detail_b]))
            overlaps.append({
                "hit_a": a.hit_id, "hit_b": b.hit_id,
                "overlap_start_sample": ov_start,
                "overlap_end_sample": ov_end,
                "overlap_samples": ov_n,
                "overlap_s": ov_n / sr,
                "range_a": [a.clip_start_sample, a.clip_end_sample],
                "range_b": [b.clip_start_sample, b.clip_end_sample],
            })

    # 重叠记录里补充可读说明（CSV 的 overlap_detail 已含坐标）
    return clips, overlaps
