#!/usr/bin/env python3
"""端到端核对：用四角彩色样片验证预览框、导出角标、输出尺寸与报告口径。

用法: python3 scripts/verify.py   （样片不存在时自动生成）
退出码 0 = 全部通过。
"""
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")
sys.path.insert(0, os.path.abspath(ROOT))

from displaycrop.core import build_plan, plan_report  # noqa: E402
from displaycrop.probe import UnsupportedTransform, parse_probe_json, probe  # noqa: E402

SAMPLES = os.path.join(ROOT, "tmp", "samples")
OUT = os.path.join(ROOT, "tmp", "verify")
os.makedirs(OUT, exist_ok=True)

FAILS = []


def check(name, cond, detail=""):
    print(("PASS  " if cond else "FAIL  ") + name + ("" if cond else f"  [{detail}]"))
    if not cond:
        FAILS.append(name)


def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def cli(*args):
    env = dict(os.environ, PYTHONPATH=os.path.abspath(ROOT))
    return run([sys.executable, "-m", "displaycrop", *args], env=env)


def probe_stream(path):
    p = run(["ffprobe", "-v", "error", "-select_streams", "v:0",
             "-show_entries",
             "stream=width,height,sample_aspect_ratio"
             ":stream_tags=rotate:stream_side_data=rotation,side_data_type",
             "-of", "json", path])
    return json.loads(p.stdout)["streams"][0]


def decode(path, vf=None, noautorotate=False):
    cmd = ["ffmpeg", "-v", "error"]
    if noautorotate:
        cmd.append("-noautorotate")
    cmd += ["-i", path]
    if vf:
        cmd += ["-vf", vf]
    cmd += ["-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]
    return subprocess.run(cmd, capture_output=True).stdout


def px(buf, w, x, y):
    i = (y * w + x) * 3
    return tuple(buf[i:i + 3])


def close(a, b, tol=40):
    return all(abs(x - y) <= tol for x, y in zip(a, b))


def corners(buf, w, h, m=12):
    return {"TL": px(buf, w, m, m), "TR": px(buf, w, w - m, m),
            "BL": px(buf, w, m, h - m), "BR": px(buf, w, w - m, h - m)}


def dominant(buf, w, h):
    """中心 1/4 区域平均色。"""
    rs = gs = bs = n = 0
    for y in range(h // 4, 3 * h // 4, 7):
        for x in range(w // 4, 3 * w // 4, 7):
            r, g, b = px(buf, w, x, y)
            rs += r; gs += g; bs += b; n += 1
    return rs // n, gs // n, bs // n


def main():
    if not os.path.exists(os.path.join(SAMPLES, "base.mp4")):
        subprocess.run([sys.executable, os.path.join(HERE, "make_samples.py")],
                       check=True)

    # 基准色：直接从 base.mp4 解码采样（自校准，不硬编码 RGB）
    base = decode(os.path.join(SAMPLES, "base.mp4"))
    BW, BH = 640, 360
    check("base 解码尺寸 640x360", len(base) == BW * BH * 3)
    BASEC = corners(base, BW, BH)
    check("base 四角互不相同",
          len({tuple(v) for v in BASEC.values()}) == 4, str(BASEC))

    # ---- 1. 探测：显示尺寸口径 ----
    expect = {"base.mp4": (640, 360), "rot90.mp4": (360, 640),
              "rot180.mp4": (640, 360), "rot270.mp4": (360, 640),
              "sar32.mp4": (960, 360), "combo.mp4": (360, 960)}
    infos = {}
    for name, dims in expect.items():
        info = probe(os.path.join(SAMPLES, name))
        infos[name] = info
        check(f"probe {name} 显示尺寸 {dims}",
              (info.display_width, info.display_height) == dims,
              f"got {info.display_width}x{info.display_height}")
    check("rot90 旋转归一化=90", infos["rot90.mp4"].rotation == 90)
    check("combo SAR=3:2 且旋转=90",
          infos["combo.mp4"].sar.numerator == 3
          and infos["combo.mp4"].rotation == 90)

    # ---- 2. 单帧核对图：尺寸与选框 ----
    png = os.path.join(OUT, "preview_rot90.png")
    r = cli("preview", os.path.join(SAMPLES, "rot90.mp4"),
            "--rect", "10,20,201,301", "-o", png)
    check("preview 命令成功", r.returncode == 0, r.stderr[-200:])
    st = probe_stream(png)
    check("核对图尺寸=显示尺寸 360x640",
          (st["width"], st["height"]) == (360, 640))
    img = decode(png)
    # 请求矩形 201x301 取偶后有效框 200x300：红框右边线在 x=210，绿框在 x=209 内
    check("核对图红框右边线", close(px(img, 360, 210, 25), (255, 0, 0), 60),
          str(px(img, 360, 210, 25)))
    check("核对图绿框左边线", close(px(img, 360, 11, 21), (0, 255, 0), 90),
          str(px(img, 360, 11, 21)))
    check("核对图内部未被框线污染", close(px(img, 360, 100, 200),
                                          px(decode(os.path.join(SAMPLES, "rot90.mp4"),
                                                    vf="scale=360:640,setsar=1"), 360, 100, 200), 30))

    # ---- 3. 全幅导出：方向与 ffmpeg 自动旋转参考逐角一致（不对称，防镜像）----
    for name, (dw, dh) in [("rot90.mp4", (360, 640)), ("rot270.mp4", (360, 640)),
                           ("rot180.mp4", (640, 360)), ("combo.mp4", (360, 960))]:
        src = os.path.join(SAMPLES, name)
        out = os.path.join(OUT, f"full_{name}")
        r = cli("crop", src, "--rect", f"0,0,{dw},{dh}", "-o", out)
        check(f"{name} 全幅导出成功", r.returncode == 0, r.stderr[-200:])
        rep = json.loads(r.stdout)
        ref = decode(src, vf=f"scale={dw}:{dh}:flags=lanczos,setsar=1")
        got = decode(out)
        check(f"{name} 导出帧尺寸 {dw}x{dh}", len(got) == dw * dh * 3)
        ok = True
        for yy in range(20, dh, 80):
            for xx in range(20, dw, 80):
                if not close(px(got, dw, xx, yy), px(ref, dw, xx, yy), 45):
                    ok = False
                    break
            if not ok:
                break
        check(f"{name} 导出画面与参考方向一致(无镜像)", ok)
        check(f"{name} 报告输出尺寸=实际",
              (rep["output_size"]["width"], rep["output_size"]["height"]) == (dw, dh))

    # ---- 4. 报告源范围映射：显示角角色块裁剪 -> 编码侧对应范围颜色一致 ----
    # 各色块在显示画面中的占据区（由样片几何推出，且与 ffmpeg 参考渲染核对过）：
    # rot90/rot270: 显示 TL 60x80 为纯色块；combo(sar 3:2): 显示 TL 60x120。
    for name, rect, dw, dh in [("rot90.mp4", (0, 0, 60, 80), 360, 640),
                               ("rot270.mp4", (0, 0, 60, 80), 360, 640),
                               ("combo.mp4", (0, 0, 60, 120), 360, 960)]:
        src = os.path.join(SAMPLES, name)
        info = infos[name]
        plan = build_plan(info, rect)
        rep = plan_report(plan)
        sr = rep["source_range_coded"]
        out = os.path.join(OUT, f"quarter_{name}")
        r = cli("crop", src, "--rect", ",".join(map(str, rect)), "-o", out)
        check(f"{name} 象限裁剪成功", r.returncode == 0, r.stderr[-200:])
        ref = decode(src, vf=f"scale={dw}:{dh}:flags=lanczos,setsar=1")
        ew, eh = rect[2] - rect[2] % 2, rect[3] - rect[3] % 2
        disp_color = dominant(decode(out), ew, eh)
        check(f"{name} 显示角色块颜色=参考 TL 颜色",
              close(disp_color, px(ref, dw, 30, 30), 60),
              f"{disp_color} vs {px(ref, dw, 30, 30)}")
        cw, ch = round(sr["w"]), round(sr["h"])
        coded = decode(src, vf=f"crop={cw}:{ch}:{round(sr['x'])}:{round(sr['y'])}",
                       noautorotate=True)
        check(f"{name} 报告源范围指向同一内容",
              close(dominant(coded, cw, ch), disp_color, 60))

    # ---- 5. 部分超出：交集模式 ----
    out = os.path.join(OUT, "intersect.mp4")
    r = cli("crop", os.path.join(SAMPLES, "base.mp4"),
            "--rect", "-50,-40,200,203", "-o", out)
    check("交集模式成功", r.returncode == 0, r.stderr[-200:])
    rep = json.loads(r.stdout)
    st = probe_stream(out)
    # 交集 (0,0,150,163) -> 高向下取偶 162
    check("交集输出尺寸=报告尺寸",
          (st["width"], st["height"]) ==
          (rep["output_size"]["width"], rep["output_size"]["height"]))
    check("交集输出尺寸=150x162", (st["width"], st["height"]) == (150, 162),
          f"{st['width']}x{st['height']}")
    check("交集内容对齐源画面", close(px(decode(out), 150, 5, 5), BASEC["TL"], 60))

    # ---- 6. 部分超出：补边模式 ----
    out = os.path.join(OUT, "pad.mp4")
    r = cli("crop", os.path.join(SAMPLES, "base.mp4"), "--rect", "-50,-40,200,200",
            "--mode", "pad", "--pad-color", "blue", "-o", out)
    check("补边模式成功", r.returncode == 0, r.stderr[-200:])
    st = probe_stream(out)
    check("补边输出尺寸=请求尺寸 200x200", (st["width"], st["height"]) == (200, 200))
    img = decode(out)
    check("补边区为指定色", close(px(img, 200, 5, 5), (0, 0, 255), 90),
          str(px(img, 200, 5, 5)))
    check("补边内容区对齐", close(px(img, 200, 55, 45), BASEC["TL"], 60),
          str(px(img, 200, 55, 45)))

    # ---- 7. 错误情形要指出原因 ----
    r = cli("crop", os.path.join(SAMPLES, "base.mp4"),
            "--rect", "1000,0,50,50", "-o", os.path.join(OUT, "none.mp4"))
    check("完全无交集报错并说明原因",
          r.returncode != 0 and "交集" in r.stderr, r.stderr[-120:])
    r = cli("crop", os.path.join(SAMPLES, "base.mp4"),
            "--rect", "0,0,1,1", "-o", os.path.join(OUT, "tiny.mp4"))
    check("裁剪过小报错并说明原因",
          r.returncode != 0 and "过小" in r.stderr or "最小" in r.stderr,
          r.stderr[-120:])
    try:
        parse_probe_json("fake", {"streams": [{
            "width": 640, "height": 360, "sample_aspect_ratio": "1:1",
            "side_data_list": [{"side_data_type": "Display Matrix",
                                "rotation": 45.0}]}]})
        check("非直角旋转判定为不支持", False)
    except UnsupportedTransform as e:
        check("非直角旋转判定为不支持", "直角" in str(e))

    # ---- 8. 批处理：共用源片、失败隔离、不覆盖他人成品 ----
    sentinel = os.path.join(OUT, "sentinel.mp4")
    with open(sentinel, "w") as f:
        f.write("KEEP-ME")
    tasks = {"tasks": [
        {"id": "ok1", "src": os.path.join(SAMPLES, "rot90.mp4"),
         "rect": [0, 0, 200, 300], "out": os.path.join(OUT, "b_ok1.mp4")},
        {"id": "bad-nointer", "src": os.path.join(SAMPLES, "rot90.mp4"),
         "rect": [9999, 0, 50, 50], "out": sentinel},
        {"id": "ok2", "src": os.path.join(SAMPLES, "rot90.mp4"),
         "rect": [100, 100, 160, 200], "mode": "pad", "pad_color": "red",
         "out": os.path.join(OUT, "b_ok2.mp4"),
         "preview": os.path.join(OUT, "b_ok2.png")},
        {"id": "bad-tiny", "src": os.path.join(SAMPLES, "rot90.mp4"),
         "rect": [0, 0, 1, 1], "out": os.path.join(OUT, "b_tiny.mp4")},
    ]}
    tpath = os.path.join(OUT, "tasks.json")
    with open(tpath, "w") as f:
        json.dump(tasks, f)
    rpath = os.path.join(OUT, "report.json")
    r = cli("batch", tpath, "--report", rpath)
    check("批处理有失败时退出码非零", r.returncode == 1, str(r.returncode))
    rep = json.load(open(rpath))
    by_id = {t["id"]: t for t in rep["tasks"]}
    check("批处理失败任务带原因",
          all(by_id[i]["status"] == "error" and by_id[i]["error"]
              for i in ("bad-nointer", "bad-tiny")))
    check("批处理成功任务不受影响",
          all(by_id[i]["status"] == "ok" for i in ("ok1", "ok2")))
    check("失败任务未覆盖已有文件", open(sentinel).read() == "KEEP-ME")
    check("成功任务成品存在",
          os.path.exists(os.path.join(OUT, "b_ok1.mp4"))
          and os.path.exists(os.path.join(OUT, "b_ok2.mp4"))
          and os.path.exists(os.path.join(OUT, "b_ok2.png")))

    # ---- 9. 成品干净：无旋转信息、方形像素、尺寸与报告一致 ----
    for f, (ew, eh) in [("b_ok1.mp4", (200, 300)), ("b_ok2.mp4", (160, 200)),
                        ("full_rot90.mp4", (360, 640)),
                        ("full_combo.mp4", (360, 960))]:
        st = probe_stream(os.path.join(OUT, f))
        sds = st.get("side_data_list") or []
        has_rot = any(sd.get("side_data_type") == "Display Matrix"
                      and float(sd.get("rotation", 0)) != 0 for sd in sds)
        tag_rot = (st.get("tags") or {}).get("rotate") not in (None, "0")
        check(f"{f} 无残留旋转信息", not has_rot and not tag_rot,
              f"side_data={sds} tags={st.get('tags')}")
        check(f"{f} 方形像素", st.get("sample_aspect_ratio") in ("1:1", "0:1"),
              st.get("sample_aspect_ratio"))
        check(f"{f} 尺寸 {ew}x{eh}", (st["width"], st["height"]) == (ew, eh))

    print()
    if FAILS:
        print(f"{len(FAILS)} 项未通过:")
        for f_ in FAILS:
            print("  -", f_)
        return 1
    print("全部核对通过。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
