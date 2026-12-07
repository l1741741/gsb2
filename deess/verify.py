"""把处理报告与合成 ground truth / 实际导出音频逐项核对。

用法：
  python3 -m deess verify --outdir deess_demo/basic \
      --ground-truth deess_demo/synth_basic/ground_truth.json
  python3 -m deess verify --outdir deess_demo/cap --require-cap
退出码：全部硬检查通过为 0，否则为 1。
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from .wavio import read_wav


def _navigate_component(gt: dict[str, Any], path: str) -> dict[str, Any] | None:
    """支持 "hf_low.hf" 这样的点路径定位 GT 组件区间。"""
    parts = path.split(".")
    comps = {c["id"]: c for c in gt.get("components", [])}
    node: Any = comps.get(parts[0])
    if node is None:
        return None
    for p in parts[1:]:
        if isinstance(node, dict) and p in node:
            node = node[p]
        else:
            return None
    return node if isinstance(node, dict) else None


def _interval(node: dict[str, Any]) -> tuple[int, int] | None:
    if "start_sample" in node and "end_sample" in node:
        return int(node["start_sample"]), int(node["end_sample"])
    return None


def _overlap_ratio(a: tuple[int, int], b: tuple[int, int]) -> float:
    lo = max(a[0], b[0])
    hi = min(a[1], b[1])
    inter = max(0, hi - lo)
    return inter / max(1, b[1] - b[0])


def run_verify(outdir: str | Path, gt_path: str | Path | None = None,
               require_cap: bool = False) -> dict[str, Any]:
    outdir = Path(outdir)
    checks: list[dict[str, Any]] = []

    def check(name: str, ok: bool, detail: str = "") -> bool:
        checks.append({"name": name, "ok": bool(ok), "detail": detail})
        return bool(ok)

    report_path = outdir / "report.json"
    if not report_path.exists():
        checks.append({"name": "report.json 存在", "ok": False,
                       "detail": f"找不到 {report_path}"})
        return {"ok": False, "checks": checks}
    report = json.loads(report_path.read_text(encoding="utf-8"))
    sr = report["input"]["sample_rate"]
    n_samples = report["input"]["samples"]

    # ---- 1. 全长产物格式与长度 ----
    for fname, key in [("processed_full.wav", "processed_full"),
                       ("original_full.wav", "original_full"),
                       ("diff_full.wav", "diff_full")]:
        p = outdir / fname
        if not check(f"文件存在 {fname}", p.exists()):
            continue
        try:
            _x, fsr, info = read_wav(p)
            check(f"{fname} 为单声道 16-bit", info["channels"] == 1 and info["sampwidth"] == 2,
                  f"ch={info['channels']} bits={info['sampwidth']}")
            check(f"{fname} 采样率一致 ({sr})", fsr == sr, f"sr={fsr}")
            check(f"{fname} 长度一致 ({n_samples} 样本)", info["frames"] == n_samples,
                  f"frames={info['frames']}")
        except Exception as exc:  # noqa: BLE001
            check(f"读取 {fname}", False, repr(exc))

    # ---- 2. 选段三元组：存在、等长、同裁切、差值恒等式 ----
    for cl in report.get("clips", []):
        cid = cl["clip_id"]
        a, b = cl["start_sample"], cl["end_sample"]
        expected_len = b - a
        paths = {k: outdir / v for k, v in cl["files"].items()}
        arrays: dict[str, list[float]] = {}
        for k, p in paths.items():
            if not check(f"[{cid}] {k} 短样存在 ({p.name})", p.exists()):
                continue
            try:
                seg, fsr, info = read_wav(p)
                arrays[k] = seg
                check(f"[{cid}] {k} 与裁切长度一致", len(seg) == expected_len,
                      f"len={len(seg)} expected={expected_len} range=[{a},{b})")
                check(f"[{cid}] {k} 采样率一致", fsr == sr)
            except Exception as exc:  # noqa: BLE001
                check(f"[{cid}] 读取 {k}", False, repr(exc))
        if all(k in arrays for k in ("orig", "processed", "diff")):
            max_err = 0.0
            for i in range(min(len(arrays["orig"]), len(arrays["processed"]), len(arrays["diff"]))):
                # 三个 WAV 各自经 int16 量化，diff 与 orig-proc 的差应在 ~2 LSB 内
                err = abs(arrays["diff"][i] - (arrays["orig"][i] - arrays["processed"][i]))
                if err > max_err:
                    max_err = err
            check(f"[{cid}] 差值 ≈ 原声−处理后（int16 量化容差 3LSB）",
                  max_err <= 3.0 / 32768.0, f"max_err={max_err:.6f}")

    # ---- 3. 封顶告警 ----
    cap_warnings = [w for w in report.get("warnings", [])
                    if w.get("code") == "max_reduction_reached"]
    if require_cap:
        check("要求出现 max_reduction_reached 告警", len(cap_warnings) >= 1,
              f"warnings={[w.get('code') for w in report.get('warnings', [])]}")
        check("至少一个候选标记 at_cap", any(c.get("at_cap") for c in report["candidates"]),
              "")
    else:
        check("默认参数下不应触发封顶（除非配置激进）",
              report["summary"]["cap_reached_count"] == 0
              or report["config"]["max_reduction_db"] < report["config"]["reduction_db"],
              f"cap={report['summary']['cap_reached_count']}")

    # ---- 4. Ground truth 逐项核对 ----
    if gt_path is not None:
        gt_path = Path(gt_path)
        if not gt_path.exists():
            check("ground_truth.json 存在", False, str(gt_path))
        else:
            gt = json.loads(gt_path.read_text(encoding="utf-8"))
            exp = gt.get("expectations", {})
            cands = report.get("candidates", [])

            if "candidate_count" in exp:
                check(f"候选总数 == GT 期望 {exp['candidate_count']}",
                      len(cands) == exp["candidate_count"],
                      f"实际 {len(cands)}：{[c['cid'] for c in cands]}")

            for ce in exp.get("processed_candidates", []):
                node = _navigate_component(gt, ce["match_component"])
                interval = _interval(node) if node else None
                tag = f"候选匹配 {ce['match_component']}"
                if interval is None:
                    check(tag + "（GT 区间可定位）", False, f"无法定位 {ce['match_component']}")
                    continue
                target_center_ms = (interval[0] + interval[1]) / 2 / sr * 1000.0
                tol = ce.get("center_tol_ms", 90.0)
                best = None
                best_score = -1.0
                for c in cands:
                    cint = (c["start_sample"], c["end_sample"])
                    ov = _overlap_ratio(interval, cint)
                    cc_ms = (c["start_ms"] + c["end_ms"]) / 2
                    center_err = abs(cc_ms - target_center_ms)
                    score = ov - center_err / 1000.0
                    if score > best_score:
                        best_score, best = score, (c, ov, center_err)
                if best is None:
                    check(tag, False, "报告中没有候选")
                    continue
                c, ov, center_err = best
                check(f"{tag} → {c['cid']} 中心偏差 ≤ {tol}ms", center_err <= tol,
                      f"center_err={center_err:.1f}ms target={target_center_ms:.1f}ms "
                      f"cand_center={(c['start_ms'] + c['end_ms']) / 2:.1f}ms")
                check(f"{tag} → {c['cid']} 区间重叠率 ≥ {ce.get('min_overlap_ratio', 0.4)}",
                      ov >= ce.get("min_overlap_ratio", 0.4), f"overlap={ov:.2f}")
                if "merged_count" in ce:
                    check(f"{tag} → {c['cid']} 合并了 {ce['merged_count']} 个近邻候选",
                          c.get("merged_count") == ce["merged_count"],
                          f"merged_from={c.get('merged_from_raw_events')}")
                if "min_high_reduction_db" in ce:
                    mh = c.get("measured_high_change_db", 0.0)
                    need = ce["min_high_reduction_db"]
                    check(f"{tag} → {c['cid']} 高频实测压低 ≥ {need}dB（处理支能量）",
                          mh <= -need, f"high_change={mh:.2f} dB")
                if "min_high_audio_reduction_db" in ce:
                    ma = c.get("measured_high_audio_change_db", 0.0)
                    need_a = ce["min_high_audio_reduction_db"]
                    check(f"{tag} → {c['cid']} 成品音频 STFT 高频压低 ≥ {need_a}dB",
                          ma <= -need_a, f"high_audio_change={ma:.2f} dB")
                if "max_low_change_db" in ce:
                    ml = c.get("measured_low_change_db", 0.0)
                    need_l = ce["max_low_change_db"]
                    check(f"{tag} → {c['cid']} 低频变化 |Δ| ≤ {need_l}dB（低频保留）",
                          abs(ml) <= need_l,
                          f"low_change={ml:.2f} dB active={c.get('low_band_active')}")

            for re_ in exp.get("rejected", []):
                node = _navigate_component(gt, re_["match_component"])
                interval = _interval(node) if node else None
                needle = re_.get("reason_contains", "")
                found = None
                # 先在 rejected_events 里找
                for e in report.get("rejected_events", []):
                    if needle and needle not in (e.get("reason", "") + e.get("reason_zh", "") + e.get("reason_detail", "")):
                        continue
                    if interval is None or _overlap_ratio(
                        interval, (e["start_sample"], e["end_sample"])
                    ) >= 0.3:
                        found = ("rejected_event", e["eid"], e["reason"])
                        break
                # 再在 persistent_regions 里找
                if found is None:
                    for p in report.get("persistent_regions", []):
                        if needle and needle not in (p.get("reason", "") + p.get("reason_zh", "")):
                            continue
                        if interval is None or _overlap_ratio(
                            interval, (p["start_sample"], p["end_sample"])
                        ) >= 0.5:
                            found = ("persistent_region", f"{p['start_ms']:.0f}-{p['end_ms']:.0f}ms",
                                     p.get("reason", ""))
                            break
                check(f"GT 组件 {re_['match_component']} 被标记为未处理（含理由 '{needle}'）",
                      found is not None, f"found={found}")

    ok = all(c["ok"] for c in checks)
    return {"ok": ok, "checks": checks, "report": str(report_path)}


def format_verify(result: dict[str, Any]) -> str:
    lines = []
    for c in result["checks"]:
        mark = "PASS" if c["ok"] else "FAIL"
        detail = c.get("detail", "")
        if not c["ok"] and detail:
            lines.append(f"[{mark}] {c['name']}  —— {detail}")
        elif detail:
            lines.append(f"[{mark}] {c['name']}  ({detail})")
        else:
            lines.append(f"[{mark}] {c['name']}")
    n_fail = sum(1 for c in result["checks"] if not c["ok"])
    lines.append("")
    lines.append(f"核对结果：{len(result['checks']) - n_fail}/{len(result['checks'])} 通过"
                 + ("，全部通过" if result["ok"] else f"，{n_fail} 项失败"))
    return "\n".join(lines)
