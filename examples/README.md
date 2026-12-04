# 三来源对照小案例

这个目录是 `replaymerge` 的可生成演示案例, 对应任务要求第 6 条: 用不同颜色和短音
区分三个来源, 并至少包含**重叠**、**一个无音轨段**和**一个跨多帧的缺口**。

## 一键生成并导出

在仓库根目录执行 (需要本机 `ffmpeg`/`ffprobe` 在 PATH 上):

```sh
bash examples/run_demo.sh
```

脚本会:

1. 用 `examples/generate_case.py` (纯标准库 + ffmpeg) 重新生成三个源 MP4 与
   `manifest.json`;
2. 跑 `check` 预检查并写 `out/check.plan.json`;
3. 分别用 `--gap-mode black` 和 `--gap-mode hold` 合成两版 12 秒成片;
4. 用 ffprobe 核对帧数 / 帧率 / 采样率。

也可以分步手动执行:

```sh
python3 examples/generate_case.py examples/case
python3 -m replaymerge check examples/case/manifest.json
python3 -m replaymerge merge examples/case/manifest.json \
  -o examples/case/out/replay_black.mp4 --gap-mode black
python3 -m replaymerge merge examples/case/manifest.json \
  -o examples/case/out/replay_hold.mp4  --gap-mode hold
```

`examples/case/` 下已附带一次生成好的素材与导出结果, 可直接播放对照;
删掉 `sources/`、`out/` 后重跑脚本即可完整复现。

## 案例时间线 (输出 30fps / 48000Hz, 总时长 12s = 360 帧 = 576000 样点)

| 来源 | 画面 | 声音 | 文件时长 | 清单 `origin` (采集起点) | 选用文件区间 | 映射到采集轴 |
|---|---|---|---|---|---|---|
| A `source_a.mp4` | 红色 `SRC-A RED`, 大字 A, 帧计数器 | 523.25Hz 短音, 每秒一个 | 5.0s/150 帧 | `0ms` | `0ms .. 4s` | `[0, 4]` |
| B `source_b.mp4` | 蓝色 `SRC-B BLUE`, 大字 B | 659.25Hz 短音, 每秒一个 | 5.0s/150 帧 | `3000ms` (毫秒) | `0 .. 4` | `[3, 7]` |
| C `source_c.mp4` | 绿色 `SRC-C GREEN`, 大字 C | **无音轨** | 4.0s/120 帧 | `17/2` (精确分数 = 8.5s) | `0 .. 7/2` | `[8.5, 12]` |

计划仲裁结果 (见 `out/replay_black.plan.json` 的 `timeline`):

| 输出序 | 内容 | 目标区间 | 帧数 | 样点 | 说明 |
|---|---|---|---:|---:|---|
| 0 | 源 A | `0:00.000 .. 0:04.000` | 120 | 192000 | 红色 + 523Hz |
| 1 | 源 B 实际采用 `[1, 4]` | `0:04.000 .. 0:07.000` | 90 | 144000 | A/B 在采集轴 `[3,4]` 重叠 1s=30 帧, 先开始的 A 保留; B 裁掉重叠前缀 |
| 2 | 缺口 | `0:07.000 .. 0:08.500` | **45** | 72000 | 跨 45 帧 (1.5s) 的空档; 音频补静音 |
| 3 | 源 C | `0:08.500 .. 0:12.000` | 105 | 168000 | 无音轨, 画面保留 + 等长静音 |

## 怎么对照导出

每个源画面右上角都烧录了**该源文件自己的帧号** `F xxxxx/总数`, 底部有进度条和
运动方块, 可以逐帧核对来源与取舍。按帧序号抽帧 (比时间 seek 更精确):

```sh
# 输出第 45 帧 (t=1.5s): 应为红色 A, 计数器 F 00045/150
ffmpeg -y -i examples/case/out/replay_black.mp4 \
  -vf "select=eq(n\,45)" -frames:v 1 /tmp/frame_045.png

# 输出第 105 帧 (t=3.5s, 重叠区内): 应为红色 A 的 F 00105/150
#   —— 证明重叠 [3,4] 归先开始的 A, 而不是蓝色 B
ffmpeg -y -i examples/case/out/replay_black.mp4 \
  -vf "select=eq(n\,105)" -frames:v 1 /tmp/frame_105.png

# 输出第 165 帧 (t=5.5s): 应为蓝色 B 的 F 00075/150
#   —— B 从文件 [1,4] 的剩余区间接上 (B 源第 30+45=75 帧)
ffmpeg -y -i examples/case/out/replay_black.mp4 \
  -vf "select=eq(n\,165)" -frames:v 1 /tmp/frame_165.png

# 黑画面版第 232 帧 (缺口中部): 纯黑
ffmpeg -y -i examples/case/out/replay_black.mp4 \
  -vf "select=eq(n\,232)" -frames:v 1 /tmp/frame_gap_black.png

# 冻结版第 232 帧: 蓝色 B 的最后一帧 F 00119/150 (t≈3.967s)
ffmpeg -y -i examples/case/out/replay_hold.mp4 \
  -vf "select=eq(n\,232)" -frames:v 1 /tmp/frame_gap_hold.png

# 输出第 300 帧 (C 区内): 绿色 C 的 F 00045/120
ffmpeg -y -i examples/case/out/replay_black.mp4 \
  -vf "select=eq(n\,300)" -frames:v 1 /tmp/frame_C.png
```

听感/波形核对:

* `replay_black.mp4` 与 `replay_hold.mp4` 的 `[0,4]` 是 A 的 523Hz 短音,
  重叠秒 `[3,4]` 听到的仍是 A (523Hz) 而不是 B;
* `[4,7]` 是 B 的 659Hz 短音 (B 文件开头 `[0,1]` 的短音随重叠前缀被裁掉);
* `[7,8.5]` 缺口与 `[8.5,12]` 的 C 段都是静音 —— 缺口补静音、无音轨段同样补静音。

## 预期的 ffprobe 结果

```
replay_black.mp4 / replay_hold.mp4:
  video: h264, 1280x720, r_frame_rate=30/1, nb_read_frames=360
  audio: aac, 48000 Hz, 2 channels
  container duration ≈ 12.000000 s
```

自动化的等价断言在仓库测试里:

```sh
python3 -m unittest discover -s tests -v
```

其中 `tests/test_integration.py` 会用小尺寸重新生成这个案例, 解码全部 360 帧
做颜色段运行长度断言 (黑版 `R120/B90/K45/G105`, 冻结版 `R120/B135/G105`),
并核对 PCM 版音频样点数严格等于 576000。
