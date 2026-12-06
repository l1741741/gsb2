"""用生成器自带真值 CSV 评估检测结果：军鼓召回、误报、镲泄漏。"""
from __future__ import annotations

import csv
import json
from dataclasses import dataclass
from pathlib import Path


@dataclass
class EvalResult:
    hits_csv: Path
    truth_csv: Path
    tolerance_s: float
    snare_truth: int
    matched_snare: int
    recall: float
    accepted_hits: int
    extra_hits: int
    hat_truth: int
    hat_events_hit: int
    hat_leak_hits: int
    matches: list[dict]
    extra: list[dict]

    def to_dict(self) -> dict:
        return {
            "hits_csv": str(self.hits_csv), "truth_csv": str(self.truth_csv),
            "tolerance_s": self.tolerance_s,
            "snare_truth": self.snare_truth, "matched_snare": self.matched_snare,
            "recall": round(self.recall, 4),
            "accepted_hits": self.accepted_hits, "extra_hits": self.extra_hits,
            "hat_truth": self.hat_truth, "hat_events_hit": self.hat_events_hit,
            "hat_leak_hits": self.hat_leak_hits,
            "matches": self.matches, "extra": self.extra,
        }


def _read(path: Path) -> list[dict]:
    with path.open("r", encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def evaluate(hits_csv: str | Path, truth_csv: str | Path,
             tolerance_ms: float = 30.0, out_json: str | Path | None = None) -> EvalResult:
    hits = _read(Path(hits_csv))
    truth = _read(Path(truth_csv))
    tol = tolerance_ms / 1000.0

    snare_truth = [t for t in truth if t["kind"].startswith("snare")]
    hat_truth = [t for t in truth if t["kind"] == "hat"]

    # 贪心最近匹配（按时间差排序后配对）
    pairs = []
    for h in hits:
        ht = float(h["onset_time_s"])
        for t in snare_truth:
            dt = abs(ht - float(t["time_s"]))
            if dt <= tol:
                pairs.append((dt, h, t))
    pairs.sort(key=lambda x: x[0])
    used_h, used_t = set(), set()
    matches = []
    for dt, h, t in pairs:
        if h["hit_id"] in used_h or t["event_id"] in used_t:
            continue
        used_h.add(h["hit_id"])
        used_t.add(t["event_id"])
        matches.append({
            "hit_id": h["hit_id"], "cid": h["cid"],
            "hit_time_s": float(h["onset_time_s"]),
            "truth_id": t["event_id"], "truth_kind": t["kind"],
            "truth_time_s": float(t["time_s"]), "delta_s": round(dt, 4),
            "score": float(h["match_score"]), "tags": h.get("tags", ""),
        })

    extra = [h for h in hits if h["hit_id"] not in used_h]
    # 误报中有多少落在镲真值附近（即镲被当成军鼓）
    hat_leak = 0
    extra_rows = []
    for h in extra:
        ht = float(h["onset_time_s"])
        near_hat = min(hat_truth, key=lambda t: abs(ht - float(t["time_s"])), default=None)
        is_hat = near_hat is not None and abs(ht - float(near_hat["time_s"])) <= tol
        if is_hat:
            hat_leak += 1
        extra_rows.append({
            "hit_id": h["hit_id"], "cid": h["cid"],
            "time_s": ht, "score": float(h["match_score"]),
            "tags": h.get("tags", ""),
            "near_truth": near_hat["event_id"] if is_hat else "",
            "near_kind": near_hat["kind"] if is_hat else "",
        })

    hat_events_hit = 0
    for t in hat_truth:
        tt = float(t["time_s"])
        if any(abs(float(h["onset_time_s"]) - tt) <= tol for h in hits):
            hat_events_hit += 1

    recall = len(matches) / len(snare_truth) if snare_truth else 0.0
    result = EvalResult(
        hits_csv=Path(hits_csv), truth_csv=Path(truth_csv), tolerance_s=tol,
        snare_truth=len(snare_truth), matched_snare=len(matches), recall=recall,
        accepted_hits=len(hits), extra_hits=len(extra),
        hat_truth=len(hat_truth), hat_events_hit=hat_events_hit,
        hat_leak_hits=hat_leak, matches=matches, extra=extra_rows)

    if out_json is not None:
        Path(out_json).write_text(
            json.dumps(result.to_dict(), ensure_ascii=False, indent=2), encoding="utf-8")
    return result


def format_eval(e: EvalResult) -> str:
    lines = [
        f"真值军鼓事件 {e.snare_truth}，匹配 {e.matched_snare}，召回率 {e.recall:.1%}（容差 {e.tolerance_s*1000:.0f}ms）",
        f"导出打点 {e.accepted_hits}，未匹配军鼓真值的额外打点 {e.extra_hits}（其中对应镲事件 {e.hat_leak_hits}）",
        f"真值镲事件 {e.hat_truth}，被打点命中 {e.hat_events_hit}",
    ]
    for m in e.matches:
        lines.append(f"  {m['hit_id']} ~ {m['truth_id']}({m['truth_kind']}) "
                     f"Δ={m['delta_s']:+.3f}s score={m['score']:.2f} {m['tags']}")
    for x in e.extra:
        lines.append(f"  [额外] {x['hit_id']} t={x['time_s']:.3f} score={x['score']:.2f} "
                     f"near={x['near_kind'] or '-'} {x['tags']}")
    return "\n".join(lines)
