"""校样作业执行器。

作业 JSON 描述多张图、每张图的若干等大选框与像素线; 本模块负责:
1. 每张图统一质量编码 4:4:4/4:2:2/4:2:0, 并回读文件内采样因子;
2. 每个选框跑两种交付方式(整张编码后局部读取 / 原区域裁切后单独编码)
   x 三种采样, 共 6 条链, 计算 Y/Cb/Cr 误差与边缘染色指标;
3. 两阶段渲染: 先收集全局最大误差确定共享量程 R, 再出图;
4. 单张坏输入(缺失/损坏/不可读)只在清单中记为 error, 不影响其它图;
5. 写 manifest.json, 再由 report 模块生成 report.md 与 index.html。
"""

from __future__ import annotations

import json
import re
from datetime import datetime
from pathlib import Path
from typing import Any

import numpy as np

from . import __version__
from .color import (
    channel_metrics,
    edge_chroma_bleed,
    edge_mask_rgb,
    nice_range,
    rgb_to_ycbcr,
)
from .jpegio import encode_jpeg, decode_rgb, load_rgb_png
from .viz import CHAIN_ORDER, DiffRow, ZoomCell, render_diff_overview, render_line_svg, render_zoom_sheet, write_line_csv

QUALITY_DEFAULT = 80

CHAIN_SPECS = [
    {"chain_id": "whole_444", "method": "whole", "ss": 0, "label": "4:4:4"},
    {"chain_id": "whole_422", "method": "whole", "ss": 1, "label": "4:2:2"},
    {"chain_id": "whole_420", "method": "whole", "ss": 2, "label": "4:2:0"},
    {"chain_id": "crop_444", "method": "crop", "ss": 0, "label": "4:4:4"},
    {"chain_id": "crop_422", "method": "crop", "ss": 1, "label": "4:2:2"},
    {"chain_id": "crop_420", "method": "crop", "ss": 2, "label": "4:2:0"},
]
WHOLE_SPECS = [s for s in CHAIN_SPECS if s["method"] == "whole"]
CROP_SPECS = [s for s in CHAIN_SPECS if s["method"] == "crop"]


def slugify(text: Any, fallback: str) -> str:
    s = re.sub(r"[^A-Za-z0-9._-]+", "-", str(text).strip().lower()).strip("-")
    return s or fallback


def _rel(path: Path, out_dir: Path) -> str:
    return path.resolve().relative_to(out_dir.resolve()).as_posix()


def resolve_box_rect(spec: dict[str, Any], W: int, H: int) -> tuple[dict[str, int], dict[str, int], bool, dict[str, bool]]:
    try:
        x, y, w, h = int(spec["x"]), int(spec["y"]), int(spec["w"]), int(spec["h"])
    except (KeyError, TypeError, ValueError) as e:
        raise ValueError(f"框定义需要整数 x,y,w,h: {spec!r} ({e})") from e
    if w <= 0 or h <= 0:
        raise ValueError(f"框宽高必须为正: {spec!r}")
    requested = {"x": x, "y": y, "w": w, "h": h}
    x0, y0 = max(x, 0), max(y, 0)
    x1, y1 = min(x + w, W), min(y + h, H)
    clipped = (x0, y0, x1, y1) != (x, y, x + w, y + h)
    if x1 <= x0 or y1 <= y0:
        raise ValueError(f"框 {spec.get('name', '')!r} 与图像 {W}x{H} 无交集")
    rect = {"x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0}
    edges = {
        "left": rect["x"] == 0,
        "right": rect["x"] + rect["w"] == W,
        "top": rect["y"] == 0,
        "bottom": rect["y"] + rect["h"] == H,
    }
    return requested, rect, clipped, edges


def _line_manifest(
    line_id: str,
    orient: str,
    coords: list[tuple[int, int]],
    csv_path: Path,
    svg_path: Path,
    out_dir: Path,
    series_meta: list[dict[str, Any]],
) -> dict[str, Any]:
    return {
        "name": line_id,
        "orient": orient,
        "pixel_count": len(coords),
        "first_coord": [coords[0][0], coords[0][1]] if coords else None,
        "last_coord": [coords[-1][0], coords[-1][1]] if coords else None,
        "csv": _rel(csv_path, out_dir),
        "svg": _rel(svg_path, out_dir),
        "chains": series_meta,
    }


def _process_line(
    *,
    line_id: str,
    orient: str,
    coords: list[tuple[int, int]],
    ref_rgb_line: np.ndarray,
    ref_ycc_line: np.ndarray,
    series: list[tuple[str, np.ndarray, np.ndarray]],
    line_dir: Path,
    out_dir: Path,
) -> dict[str, Any]:
    line_dir.mkdir(parents=True, exist_ok=True)
    csv_path = line_dir / f"{slugify(line_id, 'line')}.csv"
    svg_path = line_dir / f"{slugify(line_id, 'line')}.svg"
    write_line_csv(
        csv_path,
        line_id=line_id,
        orient=orient,
        coords=coords,
        ref_rgb=ref_rgb_line,
        ref_ycbcr=ref_ycc_line,
        series=series,
    )
    render_line_svg(
        svg_path,
        title=f"PIXEL LINE {line_id} ({orient})",
        orient=orient,
        coords=coords,
        ref_ycbcr=ref_ycc_line,
        series=[(cid, ycc) for cid, _rgb, ycc in series],
    )
    series_meta = []
    for cid, _rgb, ycc in series:
        d = ycc - ref_ycc_line
        series_meta.append(
            {
                "chain_id": cid,
                "mae": {
                    "Y": round(float(np.mean(np.abs(d[..., 0]))), 3),
                    "Cb": round(float(np.mean(np.abs(d[..., 1]))), 3),
                    "Cr": round(float(np.mean(np.abs(d[..., 2]))), 3),
                },
                "max_abs": round(float(np.max(np.abs(d))), 2),
            }
        )
    return _line_manifest(line_id, orient, coords, csv_path, svg_path, out_dir, series_meta)


class JobRunner:
    def __init__(self, job: dict[str, Any], job_path: Path, out_dir: Path, quality: int, diff_range: str | float):
        self.job = job
        self.job_path = job_path
        self.base_dir = job_path.parent
        self.out_dir = out_dir
        self.art_dir = out_dir / "artifacts"
        self.quality = quality
        self.diff_range_setting = diff_range
        self.global_max_abs = 0.0
        self.used_slugs: set[str] = set()
        self.jpeg_files = 0
        self.jpeg_bytes = 0
        self.box_count = 0
        self.line_count = 0

    def unique_slug(self, name: Any, fallback: str) -> str:
        s = slugify(name, fallback)
        base = s
        k = 1
        while s in self.used_slugs:
            s = f"{base}-{k}"
            k += 1
        self.used_slugs.add(s)
        return s

    def run(self) -> dict[str, Any]:
        self.out_dir.mkdir(parents=True, exist_ok=True)
        self.art_dir.mkdir(parents=True, exist_ok=True)

        images_manifest: list[dict[str, Any]] = []
        render_ctx: list[dict[str, Any]] = []

        for idx, entry in enumerate(self.job.get("images", [])):
            img_manifest, ctx = self._run_image(idx, entry)
            images_manifest.append(img_manifest)
            if ctx is not None:
                render_ctx.append(ctx)

        # 共享量程: auto = 作业内所有链/所有分量的全局最大绝对误差
        if isinstance(self.diff_range_setting, (int, float)):
            rng = float(self.diff_range_setting)
            rng_value = nice_range(rng) if rng > 0 else 8
        else:
            rng_value = nice_range(self.global_max_abs)

        # 第二阶段: 依赖共享量程的差异图 + 像素对照图
        for ctx in render_ctx:
            self._render_box_artifacts(ctx, rng_value)

        ok = [m for m in images_manifest if m["status"] == "ok"]
        failed = [m for m in images_manifest if m["status"] != "ok"]
        manifest = {
            "tool": "chroma_proof",
            "tool_version": __version__,
            "job": self.job.get("job"),
            "job_path": str(self.job_path),
            "generated_at": datetime.now().isoformat(timespec="seconds"),
            "quality": self.quality,
            "diff_range_setting": self.diff_range_setting,
            "diff_range_used": rng_value,
            "job_notes": self.job.get("notes", ""),
            "chroma_legend": self.job.get("chroma_legend", []),
            "images": images_manifest,
            "totals": {
                "images_total": len(images_manifest),
                "images_ok": len(ok),
                "images_failed": len(failed),
                "boxes_analyzed": self.box_count,
                "line_probes": self.line_count,
                "jpeg_files_written": self.jpeg_files,
                "jpeg_total_bytes": self.jpeg_bytes,
            },
        }
        manifest_path = self.out_dir / "manifest.json"
        manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
        return manifest

    # ---- 单张图(坏输入隔离边界) --------------------------------------
    def _run_image(self, idx: int, entry: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any] | None]:
        raw_path = str(entry.get("path", ""))
        name = entry.get("name") or Path(raw_path).stem or f"image_{idx}"
        m: dict[str, Any] = {
            "index": idx,
            "name": name,
            "input_path": raw_path,
            "status": "error",
            "boxes": [],
            "lines": [],
        }
        try:
            p = Path(raw_path)
            if not p.is_absolute():
                p = self.base_dir / p
            m["resolved_path"] = str(p)
            if not p.exists():
                raise FileNotFoundError(f"输入文件不存在: {p}")

            rgb, meta = load_rgb_png(p)
            H, W = rgb.shape[:2]
            m.update({"status": "ok", "width": W, "height": H, "source_meta": meta})

            slug = self.unique_slug(name, f"image_{idx}")
            m["slug"] = slug
            img_dir = self.art_dir / slug
            img_dir.mkdir(parents=True, exist_ok=True)

            # 1) 整张原图的三种采样版本(任务要求 1 的主产物)
            whole_records: dict[int, dict[str, Any]] = {}
            whole_dec: dict[int, np.ndarray] = {}
            enc_manifest: list[dict[str, Any]] = []
            for spec in WHOLE_SPECS:
                q = self.quality
                jpg_path = img_dir / f"{slug}__whole_{spec['label'].replace(':', '')}_q{q}.jpg"
                rec = encode_jpeg(rgb, jpg_path, quality=q, subsampling=spec["ss"])
                whole_records[spec["ss"]] = rec
                whole_dec[spec["ss"]] = decode_rgb(jpg_path)
                self.jpeg_files += 1
                self.jpeg_bytes += rec["bytes"]
                enc_manifest.append(
                    {
                        "chain_id": spec["chain_id"],
                        "file": _rel(jpg_path, self.out_dir),
                        "bytes": rec["bytes"],
                        "quality": rec["quality_requested"],
                        "subsampling_requested": rec["subsampling_label_requested"],
                        "sampling_label_from_file": rec["sampling_label_from_file"],
                        "factor_map_from_file": rec["factor_map_from_file"],
                        "sof_marker": rec["sof"]["marker"],
                        "sof_size": rec["size_from_sof"],
                        "pillow_layer": rec["pillow_layer"],
                    }
                )
            m["encodings"] = enc_manifest
            (img_dir / "sampling.json").write_text(
                json.dumps(enc_manifest, ensure_ascii=False, indent=2), encoding="utf-8"
            )

            box_ctxs: list[dict[str, Any]] = []
            box_by_name: dict[str, dict[str, Any]] = {}
            for bi, box_spec in enumerate(entry.get("boxes", [])):
                bm, ctx = self._run_box(box_spec, bi, W, H, rgb, whole_records, whole_dec, img_dir, slug)
                m["boxes"].append(bm)
                box_ctxs.append(ctx)
                if bm["name"]:
                    box_by_name[bm["name"]] = (bm, ctx)
                self.box_count += 1

            # 像素线: 挂在选框上的(两种交付方式都有)
            for li, line_spec in enumerate(entry.get("lines", [])):
                line_m = self._run_named_line(line_spec, li, W, H, rgb, whole_dec, box_by_name, img_dir)
                if line_m is not None:
                    m["lines"].append(line_m)
                    if line_spec.get("box") and line_spec["box"] in box_by_name:
                        box_by_name[line_spec["box"]][0]["lines"].append(line_m)
                    self.line_count += 1

            ctx = {"image": m, "rgb": rgb, "box_ctxs": box_ctxs}
            return m, ctx

        except Exception as e:  # 单张坏输入: 明确标记, 继续作业
            m["status"] = "error"
            m["error_type"] = type(e).__name__
            m["error"] = str(e)
            return m, None

    # ---- 单个选框: 6 条链 ---------------------------------------------
    def _run_box(
        self,
        spec: dict[str, Any],
        bi: int,
        W: int,
        H: int,
        rgb: np.ndarray,
        whole_records: dict[int, dict[str, Any]],
        whole_dec: dict[int, np.ndarray],
        img_dir: Path,
        img_slug: str,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        name = spec.get("name") or f"box_{bi}"
        requested, rect, clipped, edges = resolve_box_rect(spec, W, H)
        x0, y0, w, h = rect["x"], rect["y"], rect["w"], rect["h"]
        box_slug = slugify(name, f"box_{bi}")
        box_dir = img_dir / "boxes" / box_slug
        box_dir.mkdir(parents=True, exist_ok=True)

        ref_rgb = np.ascontiguousarray(rgb[y0 : y0 + h, x0 : x0 + w])
        ref_ycc = rgb_to_ycbcr(ref_rgb)
        edge_mask = edge_mask_rgb(ref_rgb)

        chain_manifest: list[dict[str, Any]] = []
        chain_ctx: list[dict[str, Any]] = []
        for cspec in CHAIN_SPECS:
            cid = cspec["chain_id"]
            ss = cspec["ss"]
            if cspec["method"] == "whole":
                dec_rgb = np.ascontiguousarray(whole_dec[ss][y0 : y0 + h, x0 : x0 + w])
                rec = whole_records[ss]
                jpg_path = Path(rec["path"])  # encode_jpeg 收到的绝对路径
            else:
                jpg_path = box_dir / f"crop_{cid}_q{self.quality}.jpg"
                rec = encode_jpeg(ref_rgb, jpg_path, quality=self.quality, subsampling=ss)
                dec_rgb = decode_rgb(jpg_path)
                self.jpeg_files += 1
                self.jpeg_bytes += rec["bytes"]

            if dec_rgb.shape != ref_rgb.shape:
                raise RuntimeError(
                    f"链 {cid} 解码形状 {dec_rgb.shape} 与可见选区 {ref_rgb.shape} 不一致; "
                    "编码填充不得计入可见区域"
                )
            dec_ycc = rgb_to_ycbcr(dec_rgb)
            metrics = channel_metrics(ref_ycc, dec_ycc)
            bleed = edge_chroma_bleed(ref_ycc, dec_ycc, edge_mask)
            deltas = dec_ycc - ref_ycc
            self.global_max_abs = max(self.global_max_abs, float(np.max(np.abs(deltas))))
            max_all = max(metrics[c].max_abs for c in ("Y", "Cb", "Cr"))

            chain_manifest.append(
                {
                    "chain_id": cid,
                    "method": cspec["method"],
                    "subsampling": cspec["label"],
                    "ss_code": ss,
                    "file": _rel(jpg_path, self.out_dir),
                    "bytes": int(rec["bytes"]),
                    "output_size": [int(dec_rgb.shape[1]), int(dec_rgb.shape[0])],
                    "sampling_label_from_file": rec["sampling_label_from_file"],
                    "factor_map_from_file": rec["factor_map_from_file"],
                    "sof_marker": rec["sof"]["marker"],
                    "metrics": {k: v.as_dict() for k, v in metrics.items()},
                    "edge_chroma_mae": round(bleed, 4),
                    "max_abs_all_channels": round(max_all, 1),
                }
            )
            chain_ctx.append(
                {
                    "chain_id": cid,
                    "method": cspec["method"],
                    "label": cspec["label"],
                    "dec_rgb": dec_rgb,
                    "dec_ycc": dec_ycc,
                    "deltas": deltas,
                    "metrics": metrics,
                    "bleed": bleed,
                    "bytes": int(rec["bytes"]),
                }
            )

        bm = {
            "name": name,
            "slug": box_slug,
            "requested_rect": requested,
            "rect": rect,
            "clipped": clipped,
            "edge_flags": edges,
            "width": w,
            "height": h,
            "chains": chain_manifest,
            "lines": [],
            "artifacts": {},
        }
        ctx = {"box_manifest": bm, "box_dir": box_dir, "ref_rgb": ref_rgb, "ref_ycc": ref_ycc, "chains": chain_ctx}
        return bm, ctx

    # ---- 像素线(选框内或整图) ----------------------------------------
    def _run_named_line(
        self,
        line_spec: dict[str, Any],
        li: int,
        W: int,
        H: int,
        rgb: np.ndarray,
        whole_dec: dict[int, np.ndarray],
        box_by_name: dict[str, tuple[dict[str, Any], dict[str, Any]]],
        img_dir: Path,
    ) -> dict[str, Any] | None:
        line_id = line_spec.get("name") or f"line_{li}"
        orient = str(line_spec.get("orient", "h")).lower()
        if orient not in ("h", "v"):
            raise ValueError(f"line {line_id}: orient 必须是 h 或 v")

        if line_spec.get("box"):
            ref = box_by_name.get(str(line_spec["box"]))
            if ref is None:
                raise ValueError(f"line {line_id} 引用了不存在的 box: {line_spec['box']}")
            bm, bctx = ref
            rect = bm["rect"]
            x0, y0, w, h = rect["x"], rect["y"], rect["w"], rect["h"]
            at = int(line_spec["at"])
            a = int(line_spec.get("start", 0))
            b = int(line_spec.get("end", (w if orient == "h" else h)))
            if orient == "h":
                if not (0 <= at < h):
                    raise ValueError(f"line {line_id}: 本地行 at={at} 超出框高 {h}")
                if not (0 <= a < b <= w):
                    raise ValueError(f"line {line_id}: 沿轴范围 start/end={a},{b} 超出框宽 {w}")
                gy = y0 + at
                coords = [(x0 + i, gy) for i in range(a, b)]
                ref_line_rgb = bctx["ref_rgb"][at, a:b]
                ref_line_ycc = bctx["ref_ycc"][at, a:b]
                series = [
                    (c["chain_id"], c["dec_rgb"][at, a:b], c["dec_ycc"][at, a:b])
                    for c in bctx["chains"]
                ]
                line_dir = bctx["box_dir"] / "lines"
            else:
                if not (0 <= at < w):
                    raise ValueError(f"line {line_id}: 本地列 at={at} 超出框宽 {w}")
                if not (0 <= a < b <= h):
                    raise ValueError(f"line {line_id}: 沿轴范围 start/end={a},{b} 超出框高 {h}")
                gx = x0 + at
                coords = [(gx, y0 + i) for i in range(a, b)]
                ref_line_rgb = bctx["ref_rgb"][a:b, at]
                ref_line_ycc = bctx["ref_ycc"][a:b, at]
                series = [
                    (c["chain_id"], c["dec_rgb"][a:b, at], c["dec_ycc"][a:b, at])
                    for c in bctx["chains"]
                ]
                line_dir = bctx["box_dir"] / "lines"
        else:
            # 整图级像素线: 只有整张编码的三条链
            pos = int(line_spec["pos"])
            if orient == "h":
                y = pos
                x0 = int(line_spec.get("x0", 0))
                x1 = int(line_spec.get("x1", W))
                if not (0 <= y < H) or not (0 <= x0 < x1 <= W):
                    raise ValueError(f"line {line_id}: 水平线路径越界 pos={pos} x={x0},{x1} W={W} H={H}")
                coords = [(x, y) for x in range(x0, x1)]
                ref_line_rgb = rgb[y, x0:x1]
                ref_line_ycc = rgb_to_ycbcr(ref_line_rgb)
                series = [
                    (f"whole_{lab}", whole_dec[ss][y, x0:x1], rgb_to_ycbcr(whole_dec[ss][y, x0:x1]))
                    for ss, lab in ((0, "444"), (1, "422"), (2, "420"))
                ]
            else:
                x = pos
                y0 = int(line_spec.get("y0", 0))
                y1 = int(line_spec.get("y1", H))
                if not (0 <= x < W) or not (0 <= y0 < y1 <= H):
                    raise ValueError(f"line {line_id}: 垂直线路径越界 pos={pos} y={y0},{y1}")
                coords = [(x, y) for y in range(y0, y1)]
                ref_line_rgb = rgb[y0:y1, x]
                ref_line_ycc = rgb_to_ycbcr(ref_line_rgb)
                series = [
                    (f"whole_{lab}", whole_dec[ss][y0:y1, x], rgb_to_ycbcr(whole_dec[ss][y0:y1, x]))
                    for ss, lab in ((0, "444"), (1, "422"), (2, "420"))
                ]
            line_dir = img_dir / "lines"

        return _process_line(
            line_id=line_id,
            orient=orient,
            coords=coords,
            ref_rgb_line=np.ascontiguousarray(ref_line_rgb),
            ref_ycc_line=np.ascontiguousarray(ref_line_ycc),
            series=series,
            line_dir=line_dir,
            out_dir=self.out_dir,
        )

    # ---- 第二阶段: 出图 -----------------------------------------------
    def _render_box_artifacts(self, ctx: dict[str, Any], rng: int) -> None:
        for ictx in ctx["box_ctxs"]:
            bm = ictx["box_manifest"]
            rect = bm["rect"]
            x, y, w, h = rect["x"], rect["y"], rect["w"], rect["h"]
            box_dir = ictx["box_dir"]
            ref = ictx["ref_rgb"]
            chains = {c["chain_id"]: c for c in ictx["chains"]}
            q = self.quality

            def cell(cid: str) -> ZoomCell:
                c = chains[cid]
                m = c["metrics"]
                return ZoomCell(
                    label=f"{cid} · {c['label']} · q{q}",
                    detail=(
                        f"{c['bytes']} B | MAE Y {m['Y'].mae:.2f} "
                        f"Cb {m['Cb'].mae:.2f} Cr {m['Cr'].mae:.2f}"
                    ),
                    rgb=c["dec_rgb"],
                )

            orig_cell = ZoomCell(
                label="ORIGINAL (source PNG)",
                detail=f"coords [{x},{y}] - [{x+w-1},{y+h-1}] · {w}x{h} px",
                rgb=ref,
            )
            rows = [
                [orig_cell, cell("whole_444"), cell("whole_422"), cell("whole_420")],
                [
                    ZoomCell(
                        label="ORIGINAL (source PNG)",
                        detail=f"same region · {w}x{h} visible pixels",
                        rgb=ref,
                    ),
                    cell("crop_444"),
                    cell("crop_422"),
                    cell("crop_420"),
                ],
            ]
            zoom_path = box_dir / "zoom_pixels.png"
            render_zoom_sheet(
                zoom_path,
                title=f"PIXEL ZOOM  {bm['name']}   source x={x} y={y} w={w} h={h}",
                subtitle=(
                    "nearest-neighbor enlargement: each small square is ONE decoded pixel; "
                    "top row = encode whole image then read this region; bottom row = crop region "
                    "from original first, then encode that crop. Grid marks pixel boundaries."
                ),
                rows=rows,
            )
            bm["artifacts"]["zoom_sheet"] = _rel(zoom_path, self.out_dir)

            diff_rows: list[DiffRow] = []
            for cid in CHAIN_ORDER:
                c = chains[cid]
                m = c["metrics"]
                diff_rows.append(
                    DiffRow(
                        label=cid,
                        detail=(
                            f"MAE Y {m['Y'].mae:.2f} Cb {m['Cb'].mae:.2f} Cr {m['Cr'].mae:.2f} | "
                            f"max {max(m['Y'].max_abs, m['Cb'].max_abs, m['Cr'].max_abs):.1f} | "
                            f"edgeChroma {c['bleed']:.2f}"
                        ),
                        deltas=[c["deltas"][..., 0], c["deltas"][..., 1], c["deltas"][..., 2]],
                    )
                )
            diff_path = box_dir / "diff_ycbcr.png"
            render_diff_overview(
                diff_path,
                title=f"DIFFERENCE  {bm['name']}   dY / dCb / dCr  (shared range +/- {rng})",
                rows=diff_rows,
                rng=float(rng),
            )
            bm["artifacts"]["diff_overview"] = _rel(diff_path, self.out_dir)


def run_job_file(job_path: str | Path, out_override: str | Path | None = None,
                 quality_override: int | None = None, diff_range_override: str | float | None = None) -> dict[str, Any]:
    job_path = Path(job_path).resolve()
    job = json.loads(job_path.read_text(encoding="utf-8"))
    if out_override is not None:
        out_dir = Path(out_override).resolve()
    else:
        out_spec = job.get("output", "proof_out")
        out_dir = (job_path.parent / str(out_spec)).resolve()
    quality = int(quality_override if quality_override is not None else job.get("quality", QUALITY_DEFAULT))
    dr = diff_range_override if diff_range_override is not None else job.get("diff_range", "auto")
    if isinstance(dr, str) and dr != "auto":
        dr = float(dr)
    runner = JobRunner(job, job_path, out_dir, quality, dr)
    return runner.run()
