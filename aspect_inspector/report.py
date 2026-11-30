"""Human-readable report rendering (plain text; JSON is emitted by the CLI)."""

from __future__ import annotations

from typing import Dict, List


def render_text(result: Dict) -> str:
    lines: List[str] = []
    m, d = result["master"], result["delivery"]
    lines.append("=" * 78)
    lines.append("ASPECT INSPECTION REPORT")
    lines.append("=" * 78)
    lines.append(_file_line("master  ", m))
    lines.append(_file_line("delivery", d))
    lines.append("")
    lines.append("WINDOWS")
    lines.append("-" * 78)
    for win in result["windows"]:
        lines.append(f"[{win['window']}] {win['start']:.3f}s - {win['end']:.3f}s")
        lines.extend(_side_lines("  master  ", win["master"]))
        lines.extend(_side_lines("  delivery", win["delivery"]))
        lines.append("")

    lines.append("DIFFERENCES")
    lines.append("-" * 78)
    if not result["differences"]:
        lines.append("none: delivery framing matches master in every window")
    for diff in result["differences"]:
        lines.append(
            f"* {diff['severity'].upper():<11} {diff['kind']:<13} "
            f"window={diff['window']} t={diff['pts']:.3f}s"
        )
        lines.append(f"    {diff['detail']}")
        if diff.get("screenshot"):
            lines.append(f"    evidence: {diff['screenshot']}")
    lines.append("=" * 78)
    return "\n".join(lines)


def _file_line(role: str, meta: Dict) -> str:
    return (
        f"{role}: {meta['path']}\n"
        f"          coded {meta['coded_width']}x{meta['coded_height']} "
        f"SAR={meta['sar']:.4f} rotation={meta['rotation']}deg -> "
        f"display {meta['display_width']:.1f}x{meta['display_height']:.1f} "
        f"(DAR {meta['display_aspect']:.4f}), {meta['duration']:.3f}s"
    )


def _side_lines(role: str, res: Dict) -> List[str]:
    head = (
        f"{role}: status={res['status']:<11} "
        f"frames={res['frame_count']} (black={res['black_frame_count']})"
    )
    out = [head]
    if res.get("clamp_note"):
        out.append(f"           NOTE: {res['clamp_note']}")
    if res.get("display_box_norm"):
        n = res["display_box_norm"]
        out.append(
            f"           display box norm=({n[0]:.4f},{n[1]:.4f},"
            f"{n[2]:.4f},{n[3]:.4f}) "
            f"aspect={res['display_box']['aspect']}"
        )
    elif res["reason"]:
        out.append(f"           {res['reason']}")
    for seg in res["segments"]:
        box = seg.get("display_box_norm")
        box_s = (
            f"norm=({box[0]:.3f},{box[1]:.3f},{box[2]:.3f},{box[3]:.3f})"
            if box else "no box"
        )
        out.append(
            f"           seg {seg['start']:6.3f}-{seg['end']:6.3f}s "
            f"({seg['duration']:5.3f}s) {seg['status']:<11} {box_s} {seg['note']}"
        )
    return out
