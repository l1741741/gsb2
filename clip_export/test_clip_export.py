#!/usr/bin/env python3
"""clip_export 端到端测试（可重做）。

在 $TMPDIR 下的全新目录里：
  1. 生成带可见帧号、含 B 帧、GOP=10 的 30 帧 H.264 样片；
  2. 覆盖关键帧取整、两关键帧之间开始、单帧、end=总帧数、重叠、同起点；
  3. 用独立 ffprobe/ffmpeg 核对每个产物的帧数、首帧关键帧与逐帧边界；
  4. 验证空范围/超界/重名/覆盖保护在打开输出前全部报错。

用法：  python3 -I test_clip_export.py
依赖：  与主工具相同，仅本机 ffmpeg/ffprobe + Python 标准库。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

TOOL = Path(__file__).resolve().parent / "clip_export.py"


def run_tool(workdir: Path, *args: str, expect: int = 0) -> subprocess.CompletedProcess:
    proc = subprocess.run(
        [sys.executable, "-I", str(TOOL), *args],
        cwd=workdir, capture_output=True, text=True,
    )
    label = " ".join(args)
    if proc.returncode != expect:
        raise AssertionError(
            f"[{label}] 退出码 {proc.returncode} ≠ {expect}\n"
            f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"
        )
    return proc


def ffprobe_json(path: Path) -> dict:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0",
         "-show_frames", "-show_entries", "frame=key_frame,pict_type",
         "-of", "json", str(path)],
        check=True, capture_output=True, text=True,
    ).stdout
    return json.loads(out)


def framemd5(path: Path) -> list[str]:
    out = subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error",
         "-i", str(path), "-an", "-f", "framemd5", "-"],
        check=True, capture_output=True, text=True,
    ).stdout
    return [
        line.split(",")[-1].strip()
        for line in out.splitlines()
        if line.strip() and not line.startswith("#")
    ]


def source_md5(src: Path, start: int, end: int) -> list[str]:
    out = subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", str(src),
         "-an", "-vf", f"select='between(n,{start},{end - 1})'",
         "-fps_mode", "passthrough", "-f", "framemd5", "-"],
        check=True, capture_output=True, text=True,
    ).stdout
    return [
        line.split(",")[-1].strip()
        for line in out.splitlines()
        if line.strip() and not line.startswith("#")
    ]


def main() -> int:
    work = Path(tempfile.mkdtemp(prefix="clip_export_test_"))
    print(f"工作目录：{work}")
    src = work / "sample.mp4"

    # 1) 生成测试母版：25fps、30 帧、GOP=10、2 个 B 帧、画面带帧号。
    run_tool(work, "make-sample", str(src))
    probe = ffprobe_json(src)
    frames = probe["frames"]
    assert len(frames) == 30, f"样片帧数 {len(frames)} ≠ 30"
    keyframes = [i for i, f in enumerate(frames) if int(f["key_frame"]) == 1]
    assert keyframes == [0, 10, 20], f"关键帧位置异常：{keyframes}"
    assert any(f["pict_type"] == "B" for f in frames), "样片未包含 B 帧"
    print(f"✓ 样片：30 帧，关键帧 {keyframes}，帧类型含 B")

    # 2) 片段清单（含重叠与同起点）。
    cases = [
        # name, start, end, 期望方式
        ("kf_aligned", 10, 17, None),   # 关键帧对齐，能否复制由对拍决定
        ("mid_gop", 3, 7, "reencode"),  # 两个关键帧之间开始
        ("single", 13, 14, "reencode"),  # 单帧，且起点非关键帧
        ("to_eof", 25, 30, "reencode"),  # end == 源总帧数
        ("overlap", 10, 25, None),      # 与 kf_aligned 重叠
        ("same_start", 10, 12, None),   # 与 kf_aligned 同起点
        ("from_zero", 0, 4, None),
    ]
    manifest = {
        "clips": [
            {"name": n, "start": s, "end": e, "output": f"out/{n}.mp4"}
            for n, s, e, _ in cases
        ]
    }
    manifest_path = work / "clips.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

    # 3) 导出。
    run_tool(work, "export", str(src), str(manifest_path))
    result = json.loads((work / "result_manifest.json").read_text(encoding="utf-8"))
    assert result["detected_keyframes"] == [0, 10, 20]

    by_name = {c["name"]: c for c in result["clips"]}
    for name, start, end, expect_method in cases:
        c = by_name[name]
        out = Path(c["output"])
        assert c["status"] == "ok", f"{name} 未成功：{c.get('error')}"
        if expect_method:
            assert c["method"] == expect_method, \
                f"{name} 方式 {c['method']} ≠ {expect_method}"

        # 独立核对：帧数、首帧关键帧、独立解码哈希。
        info = ffprobe_json(out)["frames"]
        want_count = end - start
        assert len(info) == want_count, f"{name} 帧数 {len(info)} ≠ {want_count}"
        assert int(info[0]["key_frame"]) == 1, f"{name} 首帧不是关键帧"

        got = framemd5(out)
        ref = source_md5(src, start, end)
        if c["method"] == "stream_copy":
            # 流复制必须逐帧与源完全一致。
            assert got == ref, f"{name} 流复制哈希与源不一致"
        else:
            # 重编码为有损：帧数与首帧已核对；清单里的 PSNR 必须达标。
            assert c["reencode_probe"]["psnr_avg"] >= 35.0
        assert c["actual_start_frame"] == start
        assert c["actual_end_frame_exclusive"] == end
        assert c["actual_frame_count"] == want_count
        print(f"✓ {name:12s} [{start:2d},{end:2d}) {want_count:2d} 帧  方式={c['method']}")

    # 至少一个关键帧对齐的片段真正走了流复制，证明复制路径可用。
    methods = {c["method"] for c in result["clips"]}
    assert "stream_copy" in methods, f"没有任何片段走流复制：{methods}"
    # 含 B 帧的截断场景应出现过回退，证明对拍不是摆设。
    fallbacks = [c for c in result["clips"]
                 if c.get("fallback_reason", "").startswith("关键帧标记未通过")]
    assert fallbacks, "预期至少一个关键帧对齐片段因 B 帧截断对拍失败而回退"
    print(f"✓ {len(fallbacks)} 个关键帧对齐片段经 framemd5 对拍后回退重编："
          f"{[c['name'] for c in fallbacks]}")

    # 4) 校验错误：空范围、超界、重名、已存在文件、覆盖母版——全部在输出前报错。
    bad = {
        "clips": [
            {"name": "empty", "start": 5, "end": 5, "output": "bad/empty.mp4"},
            {"name": "oor", "start": 28, "end": 31, "output": "bad/oor.mp4"},
            {"name": "dup_a", "start": 0, "end": 2, "output": "bad/dup.mp4"},
            {"name": "dup_b", "start": 1, "end": 3, "output": "bad/dup.mp4"},
            {"name": "exists", "start": 0, "end": 1, "output": "out/single.mp4"},
            {"name": "self", "start": 0, "end": 1, "output": "sample.mp4"},
        ]
    }
    bad_path = work / "bad.json"
    bad_path.write_text(json.dumps(bad), encoding="utf-8")
    proc = run_tool(work, "export", str(src), str(bad_path), expect=2)
    for needle in ("空范围", "超出源总帧数", "重复", "已存在", "与源文件相同"):
        assert needle in proc.stderr, f"错误信息缺少：{needle}"
    assert not (work / "bad").exists(), "校验失败时不应创建任何输出目录"
    print("✓ 空范围/超界/重名/已存在/覆盖母版均在打开输出前报错，无文件落盘")

    # 5) 重跑保护：交付文件与结果清单已存在，必须整体拒绝。
    proc2 = run_tool(work, "export", str(src), str(manifest_path), expect=2)
    assert "已存在" in proc2.stderr
    print("✓ 重跑被拒绝，既有交付与结果清单未被覆盖")

    print(f"\n全部测试通过。产物与清单保留在：{work}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
