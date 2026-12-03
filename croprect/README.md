# displaycrop — 显示坐标系核图与裁剪批处理工具

给剪辑助理用的本地工具：在**屏幕预览（显示坐标）**上标的裁剪矩形，
直接拿去裁带旋转标记或非方形像素（SAR≠1:1）的素材会偏到另一侧。
本工具统一在显示坐标系下标框、核图、裁剪与批处理，只依赖 Python 3 标准库
和本机 ffmpeg/ffprobe。

## 坐标与取整口径（全工具统一）

- **坐标原点 = 显示画面左上角**，x 向右、y 向下，单位 = 显示像素（方形像素）。
- **显示画面** = 编码帧先按旋转标记（仅支持 90° 整数倍）摆正，再按 SAR
  拉伸为方形像素后的画面，与播放器所见一致。
- 显示尺寸四舍五入到整数像素；裁剪宽高**向下取偶**（yuv420p 需要偶数），
  调整会写进报告的 `notes`。
- 报告中的 `source_range_coded` 为编码像素坐标（浮点、未取整），
  即显示矩形反推回源帧的范围。

## 用法

```bash
cd croprect

# 1. 探测：编码尺寸 / SAR / 旋转 / 显示尺寸
python3 -m displaycrop probe SRC.mp4

# 2. 单帧核对图（显示方向正确；红框=请求矩形，绿框=实际裁剪范围）
python3 -m displaycrop preview SRC.mp4 --rect 10,20,200,300 --time 1.0 -o check.png

# 3. 裁剪导出（按显示方向摆正、方形像素、无残留旋转信息）
python3 -m displaycrop crop SRC.mp4 --rect 10,20,200,300 -o out.mp4 \
    [--mode intersect|pad] [--pad-color black] [--report report.json]

# 4. 批处理（多条任务可共用同一源片；单条失败不影响其他成品）
python3 -m displaycrop batch tasks.json --report report.json
```

任务表 `tasks.json`：

```json
{"tasks": [
  {"id": "a", "src": "phone.mp4", "rect": [10, 20, 200, 300],
   "mode": "intersect", "out": "out_a.mp4", "preview": "check_a.png"},
  {"id": "b", "src": "phone.mp4", "rect": [-50, 0, 300, 400],
   "mode": "pad", "pad_color": "black", "out": "out_b.mp4", "time": 1.0}
]}
```

- `rect` 为显示坐标 `[x, y, w, h]`，允许部分超出画面。
- `mode: intersect`（默认）按交集裁剪；`mode: pad` 以固定色补边到请求尺寸。
- `time` 仅用于核对图取帧时刻（秒）。
- 输出先写临时文件再原子改名：任务失败不会覆盖该输出路径上的已有文件；
  批处理退出码 0 = 全部成功，1 = 有失败（详情见报告）。

## 错误情形（会明确指出原因）

- 矩形与画面**完全没有交集**；
- 旋转角度**不是 90° 的整数倍**（变换信息不支持）；
- 裁剪/补边结果**小于最小编码尺寸**（yuv420p 最小 2x2，取偶后不足即报错）；
- 读不到视频流、编码尺寸非法、ffmpeg 执行失败（附 ffmpeg 错误尾行）。

## 导出保证

- 画面按显示方向摆正，方形像素（`setsar=1`），h264/yuv420p；
- 重新打开**没有让播放器再转一次的旋转信息**（无 Display Matrix / rotate 标记）；
- 输出宽高与报告 `output_size` 一致。

## 演示与核对

```bash
python3 scripts/make_samples.py   # 生成四角彩色样片（含 90/180/270° 旋转、
                                  # SAR 3:2、旋转+SAR 叠加的 combo.mp4）
python3 scripts/verify.py         # 端到端核对，全部 PASS 退出码 0
```

核对内容：探测显示尺寸、核对图尺寸与选框位置、90/270° 非对称样例
**无镜像**（与 ffmpeg 自动旋转参考逐点比对）、报告源范围反查编码帧内容一致、
交集/补边尺寸与内容对齐、错误原因、批处理失败隔离、成品无旋转信息且
尺寸与报告一致。

## 已知限制

- 仅支持直角旋转；显示矩阵中带镜像翻转的素材未做识别（极少见），
  如遇到请以 `probe` 输出为准人工复核。
- 音频流如存在则重编码为 AAC 随画面导出；不做剪辑、字幕或音轨重排。
