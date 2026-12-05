# clip_export — 按可见帧序号从 H.264 MP4 母版导出独立可播放片段

本地 Python 工具，无第三方依赖（仅标准库 + 本机 `ffmpeg`/`ffprobe`）。
适用场景：剪片复核时从固定帧率、单视频轨、无声的 H.264 样片里，按可见帧
序号切出若干能单独播放的小片段，并用同一套规则决定每个片段走**流复制**
还是**重编码**，同时把实际边界写进结果清单。

## 帧号约定

- 帧号按**显示顺序**（presentation order）零基计数。
- 区间 `[start, end)`：包含 `start` 帧、排除 `end` 帧，帧数 = `end - start`。
- 合法范围：`0 ≤ start < end ≤ 源总帧数`。

## 导出方式的判定规则（每个片段同一套）

1. **先探测关键帧**（`ffprobe -show_frames`，取显示顺序的 `key_frame` 标记）。
   只有片段首帧本身是关键帧，才有资格尝试流复制；否则直接重编码。
2. **关键帧标记不等于能独立解码。** open-GOP、标记与真实随机接入点不一致、
   B 帧重排导致按包截断时切掉参考帧等情况下，流复制产物会帧数正确、首帧带
   关键帧标记，但解码内容与源不一致（实测见下文）。因此流复制后必须通过
   **framemd5 全量对拍**：
   - 产物解码帧数 == 请求帧数；
   - 产物首帧是关键帧；
   - 产物逐帧 MD5 与源文件 `[start, end)` 区间逐帧 MD5 完全相等。
3. 对拍任一条件不满足 → 删除半成品，**回退为只重编该片段**。
4. 重编码用 `select='between(n,start,end-1)'` 按显示顺序精确取帧，
   closed-GOP、首帧 IDR；核对帧数、首帧关键帧与全片 PSNR（平均 ≥ 35dB）。

所有产物均以临时文件生成、核对通过后原子改名落盘；任何核对失败都不会
留下半截交付文件。整批导出采用事务式语义：任一片段失败即中止，本批已
落盘的交付与临时结果清单会一并清理，不出现"有交付、无清单"的中间状态。

## 用法

```bash
# 1) 生成带可见帧号、含 B 帧的测试母版（testsrc2 左上角显示帧号/时间码）
python3 -I clip_export.py make-sample sample.mp4

# 2) 只探测：源的关键帧 + 清单里每项是否具备流复制资格（不写任何文件）
python3 -I clip_export.py probe sample.mp4 --manifest clips.json

# 3) 正式导出；--dry-run 只做校验与方式判定
python3 -I clip_export.py export sample.mp4 clips.json [--result result.json] [--dry-run]
```

清单格式见 `manifest.example.json`；`output` 相对路径相对于清单所在目录。
结果清单默认写到清单同目录的 `result_manifest.json`，逐片段记录请求起止、
实际起止、帧数、采用方式（`stream_copy`/`reencode`）、回退原因、首末帧 MD5
与探测到的全部关键帧。

## 打开输出前完成的校验

以下问题一次性全部报出（退出码 2），且不会创建任何输出目录或文件：

- 空范围（`end <= start`）、负帧号；
- `end` 超出源总帧数；
- 输出名在清单内重复；
- 交付文件已存在、输出路径等于源文件（母版与既有交付一律不覆盖）；
- 结果清单已存在同样拒绝；
- 源不是单视频轨、不是 H.264、VFR、帧数声明与实际不符等也直接拒绝。

片段之间允许重叠、允许同一源帧起点，按清单逐项独立导出。

## 边界行为的实测说明（含 B 帧时为什么需要对拍）

用 GOP=10、每 GOP 2 个 B 帧的 30 帧样片（帧类型
`IBPBPBBPBPI…`，关键帧在 0/10/20）实测：

- `[10,17)` 首帧是关键帧，流复制 + framemd5 对拍通过 → **stream_copy**；
- `[3,7)`、单帧 `[13,14)`、`[25,30)`（end 等于总帧数 30）首帧非关键帧
  → **reencode**，首末帧可见编号分别精确为 3/6、13、25/29；
- `[10,12)`、`[10,25)`、`[0,4)` 首帧虽都是关键帧，流复制产物**帧数正确、
  首帧带关键帧标记，但末帧 MD5 对不上** → 自动回退重编码。

最后一种情况的机理：ffmpeg 流复制的 `-frames:v` 按**解码包序（DTS）**截断，
而显示顺序（PTS）因 B 帧重排与包序不同。`-ss 0.4 -frames:v 2 -c copy`
实际取走的是显示帧 10（I）与 12（P），夹在中间、DTS 更晚的显示帧 11（B）
被切掉：

```
源包序（pts,dts,flags）： 0,-1024,K__ | 1024,-512 | 512,0 | 2048,512 | ...
流复制取两个包：          0,-1024,K__ | 1536,-512      # 显示帧 11（pts=512）丢失
```

这正是"关键帧标记不足以证明独立从首帧解码/边界正确"的实际案例，也是工具
坚持 framemd5 对拍、失败即重编的原因。

## 可直接重做的 ffmpeg 命令

生成测试母版（可见帧号 + B 帧，关键帧间隔 10）：

```bash
ffmpeg -f lavfi -i "testsrc2=size=640x360:rate=25:duration=1.2" -an \
  -c:v libx264 -pix_fmt yuv420p -g 10 -keyint_min 10 -bf 2 -sc_threshold 0 \
  -crf 16 -movflags +faststart sample.mp4
```

查看关键帧与帧类型（显示顺序）：

```bash
ffprobe -v error -select_streams v:0 \
  -show_entries frame=key_frame,pict_type -of csv=p=0 sample.mp4
```

工具内部对应的两种导出命令（以 `[10,17)`、25fps 为例）：

```bash
# 流复制（须再过 framemd5 对拍）
ffmpeg -ss 0.400000000 -i sample.mp4 -map 0:v:0 -frames:v 7 \
  -c copy -movflags +faststart out.mp4

# 重编码：select 按显示顺序精确取帧，closed-GOP 首帧 IDR
ffmpeg -i sample.mp4 -an -vf "select='between(n,10,16)'" -fps_mode passthrough \
  -c:v libx264 -preset slow -crf 18 -pix_fmt yuv420p \
  -x264-params "keyint=250:min-keyint=250:scenecut=0:open-gop=0" \
  -movflags +faststart out.mp4
```

对拍与核对：

```bash
# 源区间逐帧哈希
ffmpeg -i sample.mp4 -an -vf "select='between(n,10,16)'" -fps_mode passthrough -f framemd5 -
# 产物逐帧哈希（流复制要求两者逐行相等）
ffmpeg -i out.mp4 -an -f framemd5 -
# 重编码产物的全片 PSNR
ffmpeg -i sample.mp4 -i out.mp4 -an -filter_complex \
  "[0:v]select='between(n,10,16)',setpts=PTS-STARTPTS[a];[a][1:v]psnr=f=-" -f null -
```

> ffmpeg 9 已移除 `-vsync`，工具自动探测并使用 `-fps_mode passthrough`，
> 老版本 ffmpeg 自动回退 `-vsync 0`；psnr 统计文件选项为 `f=-`。

## 端到端测试

```bash
python3 -I test_clip_export.py
```

在临时目录里完成：生成样片 → 七类边界片段导出 → 独立 ffprobe/framemd5
核对 → 校验错误与覆盖保护验证，全部断言通过后退出 0。

## 本版限制

固定帧率、单视频轨、H.264/MP4、无声样片；多轨（含音轨/字幕）、VFR、
其他编码、旋转元数据（display matrix）等场景会直接报错而不是猜测处理，
留给后续版本。
