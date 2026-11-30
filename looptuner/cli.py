"""looptuner 命令行入口。

典型流程:
  python -m looptuner scan input.wav --head 1.0 --tail 5.0 --head-window 0.2 \\
      --tail-window 0.3 --duration 4.0 --tolerance 0.02 -s session.json
  python -m looptuner list   -s session.json
  python -m looptuner lock c0001 -s session.json
  python -m looptuner tune --overlap 0.05 -s session.json
  python -m looptuner report -s session.json
  python -m looptuner export -o build/ -s session.json
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from dataclasses import asdict

from . import __version__
from .engine import (
    DEFAULT_THRESHOLDS,
    Candidate,
    evaluate_eligibility,
    score_processed,
    search_candidates,
)
from .exporter import export_loop
from .session import candidate_from_dict, load_session, save_session
from .wavio import read_wav


def parse_time(value: str, framerate: int) -> int:
    """时间解析:纯数字按秒;以 s 结尾也是秒;以 smp 结尾按采样帧。"""

    v = value.strip().lower()
    if v.endswith("smp"):
        return int(float(v[:-3]))
    if v.endswith("s"):
        v = v[:-1]
    return int(round(float(v) * framerate))


def fmt_sec(frame: int, fr: int) -> str:
    return f"{frame / fr:.4f}s"


def add_common_session(p: argparse.ArgumentParser) -> None:
    p.add_argument("-s", "--session", default="looptuner.session.json",
                   help="会话 JSON 路径(默认 looptuner.session.json)")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="looptuner",
                                description="PCM WAV 离线循环接点筛选与导出(纯标准库)")
    p.add_argument("--version", action="version", version=__version__)
    sub = p.add_subparsers(dest="command", required=True)

    s = sub.add_parser("scan", help="扫描候选接点并写会话")
    s.add_argument("wav", help="本地 PCM WAV 输入")
    s.add_argument("--head", required=True, help="头部窗口中心(秒,如 1.0)")
    s.add_argument("--tail", required=True, help="尾部窗口中心(秒)")
    s.add_argument("--head-window", required=True, help="头部搜索半宽(秒)")
    s.add_argument("--tail-window", required=True, help="尾部搜索半宽(秒)")
    s.add_argument("--duration", required=True, type=float, help="目标循环时长(秒)")
    s.add_argument("--tolerance", required=True, type=float, help="时长容许偏差(秒)")
    s.add_argument("--overlap-min", default="0.01", help="最小重叠(秒,默认 0.01)")
    s.add_argument("--overlap-max", default="0.2", help="最大重叠(秒,默认 0.2)")
    s.add_argument("--overlap-step", default="0.002", help="重叠枚举步长(秒,默认 0.002)")
    s.add_argument("--step", default="0.002", help="位置枚举步长(秒,默认 0.002)")
    s.add_argument("--curve", choices=["equal_power", "linear"], default="equal_power")
    s.add_argument("--max-candidates", type=int, default=12)
    s.add_argument("--allow-silent", action="store_true",
                   help="允许静音候选进入可选列表(默认静音被排除)")
    for key, helptext in [
        ("max-jump", "最大接缝样本跳变门限(归一化,默认 0.05)"),
        ("max-mismatch", "重叠区失配 RMS 门限(默认 0.10)"),
        ("max-level-db", "接缝前后电平差门限 dB(默认 3)"),
        ("dip-db", "重叠区跌落门限 dB(默认 20)"),
        ("silence-floor-db", "静音判定电平 dB(默认 -55)"),
    ]:
        s.add_argument(f"--{key}", type=float, default=None, help=helptext)
    add_common_session(s)

    lst = sub.add_parser("list", help="列出会话中的候选")
    add_common_session(lst)
    lst.add_argument("--json", action="store_true", help="输出完整 JSON")

    lk = sub.add_parser("lock", help="锁定候选进入试听/导出")
    lk.add_argument("candidate_id")
    add_common_session(lk)

    unl = sub.add_parser("unlock", help="解除锁定")
    add_common_session(unl)

    tu = sub.add_parser("tune", help="对锁定候选微调重叠长度并重新按实际处理评分")
    tu.add_argument("--overlap", required=True, help="新的重叠长度(秒或 Nsmp)")
    tu.add_argument("--curve", choices=["equal_power", "linear"], default=None)
    add_common_session(tu)

    rp = sub.add_parser("report", help="打印候选完整指标报告")
    rp.add_argument("candidate_id", nargs="?", default=None, help="省略时报告锁定候选")
    add_common_session(rp)

    ex = sub.add_parser("export", help="导出单圈循环与三圈试听 WAV")
    ex.add_argument("candidate_id", nargs="?", default=None, help="省略时导出锁定候选")
    ex.add_argument("-o", "--out-dir", default="looptuner_build")
    add_common_session(ex)
    return p


def thresholds_from_args(args: argparse.Namespace) -> dict:
    thr = dict(DEFAULT_THRESHOLDS)
    mapping = {
        "max_jump": args.max_jump,
        "max_mismatch": args.max_mismatch,
        "max_level_db": args.max_level_db,
        "dip_db": args.dip_db,
        "silence_floor_db": args.silence_floor_db,
    }
    for k, v in mapping.items():
        if v is not None:
            thr[k] = v
    return thr


def print_candidate_table(cands: list[Candidate], fr: int) -> None:
    header = f"{'id':6} {'head':>9} {'tail':>9} {'overlap':>8} {'duration':>9} {'cost':>8}  状态/主因"
    print(header)
    print("-" * len(header))
    for c in cands:
        if c.eligible:
            status = "可选"
        else:
            status = "接近项: " + "; ".join(c.reasons[:2])
        worst = max(c.channels, key=lambda m: m.jump) if c.channels else None
        print(f"{c.id:6} {fmt_sec(c.head, fr):>9} {fmt_sec(c.tail, fr):>9} "
              f"{fmt_sec(c.overlap, fr):>8} {c.duration_sec:>9.4f} {c.cost:>8.5f}  "
              f"{'[静音] ' if c.silent else ''}{status}")


def cmd_scan(args: argparse.Namespace) -> int:
    src = read_wav(args.wav)
    fr = src.framerate
    hc = parse_time(args.head, fr)
    tc = parse_time(args.tail, fr)
    hh = parse_time(args.head_window, fr)
    th = parse_time(args.tail_window, fr)
    omin = parse_time(args.overlap_min, fr)
    omax = parse_time(args.overlap_max, fr)
    ostep = max(1, parse_time(args.overlap_step, fr))
    pstep = max(1, parse_time(args.step, fr))
    thr = thresholds_from_args(args)

    cands, duration_misses = search_candidates(
        src, hc, tc, hh, th,
        args.duration, args.tolerance,
        max(1, omin), max(1, omax), ostep, pstep,
        args.curve, thr, args.max_candidates, args.allow_silent,
    )

    save_session(args.session, {
        "source": {"path": src.path, "sha256": src.sha256(),
                   "framerate": fr, "channels": src.nchannels,
                   "sampwidth_bytes": src.sampwidth, "frames": src.nframes},
        "params": {
            "head_center": hc, "tail_center": tc, "head_half": hh, "tail_half": th,
            "target_sec": args.duration, "tolerance_sec": args.tolerance,
            "overlap_min": max(1, omin), "overlap_max": max(1, omax),
            "overlap_step": ostep, "pos_step": pstep, "curve": args.curve,
            "allow_silent": args.allow_silent, "thresholds": thr,
            "max_candidates": args.max_candidates,
        },
        "candidates": [asdict(c) for c in cands],
        "duration_near_misses": duration_misses,
        "locked_id": None,
    })

    if not cands and duration_misses:
        print("当前设置没有可处理的候选。最接近的位置对:")
        for d in duration_misses:
            print(f"  head={fmt_sec(d['head'], fr)} tail={fmt_sec(d['tail'], fr)} "
                  f"时长={d['duration_sec']:.4f}s  {d['reasons'][0]}")
        print(f"\n会话已保存: {args.session}")
        return 2

    eligible = [c for c in cands if c.eligible and (args.allow_silent or not c.silent)]
    print_candidate_table(cands, fr)
    print(f"\n可选候选 {len(eligible)} 个 / 总计 {len(cands)} 个;会话已保存: {args.session}")
    if not eligible:
        print("没有通过全部质量门限的候选,上方『接近项』给出各自不满足的条件。")
        return 2
    return 0


def _open_session(session_path: str):
    data = load_session(session_path)
    src = read_wav(data["source"]["path"])
    if src.sha256() != data["source"]["sha256"]:
        raise ValueError("源 WAV 已变化(sha256 不匹配),请重新 scan")
    cands = [candidate_from_dict(dict(d)) for d in data["candidates"]]
    return data, src, cands


def cmd_list(args: argparse.Namespace) -> int:
    data, src, cands = _open_session(args.session)
    if args.json:
        print(json.dumps({"candidates": [asdict(c) for c in cands],
                          "duration_near_misses": data.get("duration_near_misses", []),
                          "locked_id": data.get("locked_id")},
                         ensure_ascii=False, indent=2))
        return 0
    if not cands:
        print("会话中无候选(目标时长无解,接近项见 report):")
        for d in data.get("duration_near_misses", []):
            print(f"  head={fmt_sec(d['head'], src.framerate)} "
                  f"tail={fmt_sec(d['tail'], src.framerate)} {d['reasons'][0]}")
        return 2
    print_candidate_table(cands, src.framerate)
    if data.get("locked_id"):
        print(f"\n已锁定: {data['locked_id']}")
    return 0


def _find(cands: list[Candidate], cid: str) -> Candidate:
    for c in cands:
        if c.id == cid:
            return c
    raise SystemExit(f"候选 {cid} 不存在")


def cmd_lock(args: argparse.Namespace) -> int:
    data, _, cands = _open_session(args.session)
    cand = _find(cands, args.candidate_id)
    data["locked_id"] = cand.id
    save_session(args.session, data)
    print(f"已锁定 {cand.id}(head={cand.head} tail={cand.tail} overlap={cand.overlap})")
    return 0


def cmd_unlock(args: argparse.Namespace) -> int:
    data, _, _ = _open_session(args.session)
    data["locked_id"] = None
    save_session(args.session, data)
    print("已解除锁定")
    return 0


def cmd_tune(args: argparse.Namespace) -> int:
    data, src, cands = _open_session(args.session)
    locked_id = data.get("locked_id")
    if not locked_id:
        raise SystemExit("没有锁定候选,请先 lock")
    cand = _find(cands, locked_id)
    new_overlap = parse_time(args.overlap, src.framerate)
    curve = args.curve or data["params"]["curve"]
    L = cand.tail - cand.head
    if not (1 <= new_overlap <= L):
        raise SystemExit(f"重叠 {new_overlap} 帧超出 [1, {L}]")
    if cand.tail + new_overlap > src.nframes:
        raise SystemExit(
            f"重叠 {new_overlap} 帧会超出文件尾:tail={cand.tail} + overlap > "
            f"nframes={src.nframes};可选上限 {src.nframes - cand.tail} 帧")
    tuned = score_processed(src, cand.head, cand.tail, new_overlap, curve)
    tuned.id = cand.id
    evaluate_eligibility(tuned, data["params"]["thresholds"])
    for i, c in enumerate(cands):
        if c.id == locked_id:
            cands[i] = tuned
    data["candidates"] = [asdict(c) for c in cands]
    data["params"]["curve"] = curve
    save_session(args.session, data)
    print(f"已用重叠 {fmt_sec(new_overlap, src.framerate)}({new_overlap} 帧)重新处理 {tuned.id}:")
    print_candidate_table([tuned], src.framerate)
    return 0 if tuned.eligible else 2


def cmd_report(args: argparse.Namespace) -> int:
    data, src, cands = _open_session(args.session)
    cid = args.candidate_id or data.get("locked_id")
    if not cid:
        raise SystemExit("请指定候选 id 或先 lock")
    cand = _find(cands, cid)
    fr = src.framerate
    print(f"候选 {cand.id}  状态: {'可选' if cand.eligible else '接近项'}")
    print(f"  源采样区间: [{cand.head}, {cand.tail})  "
          f"({fmt_sec(cand.head, fr)} → {fmt_sec(cand.tail, fr)})  "
          f"源文件: {data['source']['path']}")
    print(f"  成品时长: {cand.duration_sec:.4f}s({cand.duration_frames} 帧);"
          f" 重叠: {fmt_sec(cand.overlap, fr)}({cand.overlap} 帧); 成本: {cand.cost}")
    if not cand.eligible:
        for r in cand.reasons:
            print(f"  不满足: {r}")
    print(f"  {'ch':>2} {'jump':>8} {'mismatch':>9} {'pre dB':>8} {'post dB':>9} "
          f"{'ΔdB':>7} {'重叠最低dB':>10} {'参考dB':>8} {'peak':>7} 最明显不连续")
    for m in cand.channels:
        print(f"  {m.channel:>2} {m.jump:>8.5f} {m.blend_mismatch:>9.5f} "
              f"{m.pre_level_db:>8.2f} {m.post_level_db:>9.2f} {m.level_delta_db:>7.2f} "
              f"{m.min_blend_level_db:>10.2f} {m.ref_level_db:>8.2f} {m.peak:>7.4f} "
              f"{m.worst}({m.worst_value})")
    return 0 if cand.eligible else 2


def cmd_export(args: argparse.Namespace) -> int:
    data, src, cands = _open_session(args.session)
    cid = args.candidate_id or data.get("locked_id")
    if not cid:
        raise SystemExit("请指定候选 id 或先 lock")
    cand = _find(cands, cid)
    curve = data["params"]["curve"]
    stem = f"{os.path.splitext(os.path.basename(src.path))[0]}.{cand.id}"
    report = export_loop(src, cand.head, cand.tail, cand.overlap, curve,
                         args.out_dir, stem)
    report["candidate_id"] = cand.id
    report_path = os.path.join(args.out_dir, f"{stem}.report.json")
    os.makedirs(args.out_dir, exist_ok=True)
    with open(report_path, "w", encoding="utf-8") as fh:
        json.dump(report, fh, ensure_ascii=False, indent=2, sort_keys=True)
        fh.write("\n")
    print(f"循环 WAV : {report['loop_path']}  ({report['loop_duration_sec']:.4f}s)")
    print(f"三圈试听 : {report['preview_path']}  ({report['preview_duration_sec']:.4f}s)")
    print(f"报告 JSON: {os.path.abspath(report_path)}")
    if report["clipped_samples_loop"] or report["clipped_samples_preview"]:
        print(f"注意:检测到峰值溢出,写回时被夹住的样本数 "
              f"loop={report['clipped_samples_loop']} preview={report['clipped_samples_preview']}")
    else:
        print("峰值检查:无溢出样本")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    handlers = {
        "scan": cmd_scan, "list": cmd_list, "lock": cmd_lock, "unlock": cmd_unlock,
        "tune": cmd_tune, "report": cmd_report, "export": cmd_export,
    }
    try:
        return handlers[args.command](args)
    except (ValueError, OSError) as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
