"""取帧正确性校验。

三种互相独立的核对手段:

1. ``exact``: 把导出的单帧与测试片母版 PNG 做逐像素比对
   (测试片用 FFV1 lossless 编码时应完全一致, 可证明 select 帧序号与
   ffprobe 帧表 / PTS 落帧完全对应);
2. ``glyph``: 用自带位图字模对画面里烧录的帧编号做模板匹配 OCR
   (对 H.264 有损片同样可用);
3. ``barcode``: 解码画面角落烧录的二进制帧号条码 (机器可读, 抗压缩)。

校验结果写入 ``<outdir>/verification/verify_report.json|.md``,
有任一已执行检查失败时命令返回非零。
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from . import bitmapfont as font
from .pngcodec import PNGImage, luma, read_png


def decode_barcode(img: PNGImage, spec: Dict[str, Any]) -> Optional[int]:
    """按 layout.barcode 规格采样网格中心, 解码行优先 MSB 二进制。"""
    rgb = img.rgb
    w, h = img.width, img.height
    x0, y0 = int(spec["x"]), int(spec["y"])
    cell = int(spec["cell"])
    cols, rows, bits = int(spec["cols"]), int(spec["rows"]), int(spec["bits"])
    lum = luma(rgb, w, h)
    code = 0
    for k in range(bits):
        r, c = divmod(k, cols)
        cx = x0 + c * cell + cell // 2
        cy = y0 + r * cell + cell // 2
        patch = []
        for dy in range(-cell // 6, cell // 6 + 1):
            for dx in range(-cell // 6, cell // 6 + 1):
                px, py = cx + dx, cy + dy
                if 0 <= px < w and 0 <= py < h:
                    patch.append(lum[py * w + px])
        if not patch:
            return None
        mean = sum(patch) / len(patch)
        bit = 1 if mean >= 128 else 0
        code = (code << 1) | bit
    return code


def recognize_number(img: PNGImage, num_spec: Dict[str, Any]
                      ) -> Tuple[str, List[Dict[str, Any]]]:
    """识别烧录的十进制帧编号, 返回 (字符串, 每位详情)。"""
    rgb = img.rgb
    w = img.width
    lum = luma(rgb, img.width, img.height)
    x0, y0 = int(num_spec["x"]), int(num_spec["y"])
    scale = int(num_spec["scale"])
    digits = int(num_spec.get("digits", 4))
    pitch = font.ADVANCE * scale
    gw, gh = font.GLYPH_W * scale, font.GLYPH_H * scale
    got_chars: List[str] = []
    details: List[Dict[str, Any]] = []
    for k in range(digits):
        gx, gy = x0 + k * pitch, y0
        crop: List[int] = []
        for yy in range(gy, gy + gh):
            for xx in range(gx, gx + gw):
                if 0 <= xx < img.width and 0 <= yy < img.height:
                    crop.append(lum[yy * w + xx])
                else:
                    crop.append(0)
        ch, score, scores = font.match_digit(crop, gw, gh, scale)
        got_chars.append(ch)
        best_other = min((v for c, v in scores.items() if c != ch), default=1.0)
        details.append({"position": k, "recognized": ch, "mismatch": round(score, 4),
                        "margin": round(best_other - score, 4)})
    return "".join(got_chars), details


def _load_mapping(outdir: Path) -> Dict[str, Any]:
    mp = outdir / "mapping.json"
    if not mp.is_file():
        raise FileNotFoundError(f"缺少 {mp}; 请先运行 generate")
    return json.loads(mp.read_text(encoding="utf-8"))


def verify_outdir(outdir: Path, masters_dir: Optional[Path] = None,
                  layout_path: Optional[Path] = None,
                  check: str = "auto",
                  master_pattern: str = "frame_{index:06d}.png") -> Dict[str, Any]:
    outdir = Path(outdir)
    mapping = _load_mapping(outdir)
    layout: Optional[Dict[str, Any]] = None
    if layout_path and Path(layout_path).is_file():
        layout = json.loads(Path(layout_path).read_text(encoding="utf-8"))
    elif (outdir / "fixture_layout.json").is_file():
        layout = json.loads((outdir / "fixture_layout.json").read_text(encoding="utf-8"))

    do_exact = check in ("exact", "all", "auto") and masters_dir is not None
    do_glyph = check in ("glyph", "all", "auto") and layout is not None
    if check == "exact" and masters_dir is None:
        raise ValueError("--check exact 需要 --masters 母版目录")
    if check == "glyph" and layout is None:
        raise ValueError("--check glyph 需要 --layout layout.json")
    if check == "auto" and masters_dir is None and layout is None:
        raise ValueError("auto 校验需要 --masters 或 --layout")

    results: List[Dict[str, Any]] = []
    n_pass = n_fail = 0
    for sm in mapping["slots"]:
        if sm["status"] != "ok":
            results.append({"slot": sm["slot"], "status": "missing",
                            "missing_reason": sm.get("missing_reason"),
                            "checks": {}})
            continue
        slot_path = outdir / sm["slot_file"]
        item: Dict[str, Any] = {"slot": sm["slot"], "frame_index": sm["frame_index"],
                                "slot_file": sm["slot_file"], "checks": {}}
        slot_img = read_png(slot_path)

        if do_exact:
            master_path = Path(masters_dir) / master_pattern.format(index=sm["frame_index"])
            if not master_path.is_file():
                item["checks"]["exact"] = {"ok": False, "error": f"母版不存在: {master_path}"}
                n_fail += 1
            else:
                master_img = read_png(master_path)
                same_dim = (slot_img.width, slot_img.height, slot_img.channels) == \
                           (master_img.width, master_img.height, master_img.channels) or \
                           (slot_img.width, slot_img.height) == (master_img.width, master_img.height)
                same_px = slot_img.rgb == master_img.rgb
                ok = bool(same_px) and same_dim
                item["checks"]["exact"] = {
                    "ok": ok, "master": str(master_path),
                    "slot_size": [slot_img.width, slot_img.height],
                    "master_size": [master_img.width, master_img.height],
                    "pixel_identical": bool(same_px),
                }
                n_pass += int(ok)
                n_fail += int(not ok)

        if do_glyph and layout:
            num_spec = layout.get("number")
            if num_spec:
                got, details = recognize_number(slot_img, num_spec)
                expected = str(sm["frame_index"]).zfill(int(num_spec.get("digits", 4)))
                glyph_ok = got == expected and all(d["mismatch"] < 0.35 for d in details)
                item["checks"]["glyph"] = {"ok": glyph_ok, "expected": expected,
                                           "recognized": got, "digits": details}
                n_pass += int(glyph_ok)
                n_fail += int(not glyph_ok)
            bc_spec = layout.get("barcode")
            if bc_spec:
                code = decode_barcode(slot_img, bc_spec)
                bc_ok = code == sm["frame_index"]
                item["checks"]["barcode"] = {"ok": bc_ok, "expected": sm["frame_index"],
                                             "decoded": code}
                n_pass += int(bc_ok)
                n_fail += int(not bc_ok)

        results.append(item)

    report = {
        "tool": "contact_sheet.verify",
        "check_mode": check,
        "masters": str(masters_dir) if masters_dir else None,
        "layout": str(layout_path) if layout_path else None,
        "total_slots": len(mapping["slots"]),
        "ok_slots": mapping["counts"]["ok"],
        "checks_passed": n_pass,
        "checks_failed": n_fail,
        "all_passed": n_fail == 0 and n_pass > 0,
        "results": results,
    }
    vdir = outdir / "verification"
    vdir.mkdir(parents=True, exist_ok=True)
    (vdir / "verify_report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    md = ["# 取帧校验报告", "",
          f"- 校验模式: `{check}`",
          f"- 执行检查通过: {n_pass}; 失败: {n_fail}",
          f"- 结论: {'✅ 全部通过' if report['all_passed'] else '❌ 存在失败'}", ""]
    for item in results:
        if item.get("status") == "missing":
            md.append(f"- #{item['slot']:03d}: 缺失格 ({item.get('missing_reason')}), 跳过像素校验")
            continue
        bits = []
        for name, res in item["checks"].items():
            mark = "PASS" if res.get("ok") else "FAIL"
            extra = ""
            if name == "glyph":
                extra = f" 期望 {res['expected']} 识别 {res['recognized']}"
            elif name == "barcode":
                extra = f" 期望 {res['expected']} 解码 {res['decoded']}"
            elif name == "exact":
                extra = f" 像素一致={res.get('pixel_identical')}"
            bits.append(f"{name}:{mark}{extra}")
        md.append(f"- #{item['slot']:03d} F{item['frame_index']:05d}: " + "; ".join(bits))
    (vdir / "verify_report.md").write_text("\n".join(md) + "\n", encoding="utf-8")
    return report
