# WaveCache — 离线多级波形缓存工具

给声效组的「几秒到几分钟」PCM WAV 做可滚动波形缓存的纯 Python 工具：

- **分块读取**本地 PCM WAV（8/16/24/32-bit，单/多声道），内存由 `--chunk-frames` 限定，不整段加载；
- **多级 min/max 金字塔**：近看有细节，远看时 1 个样本的短尖峰也不会被均值抹平；每个层级末尾不足一组的尾桶照样写入；
- **本地 Canvas 2D 查看器**：任意区间、任意倍率查询，缩放/平移以绝对帧坐标对齐，跨层级不跳邻区；
- **失效识别**：源文件内容变化（SHA-256 + 大小/mtime + WAV 参数）或缓存半写/损坏（清单 + 每级 SHA-256/大小/头校验）都会被检出，绝不返回旧结果；
- **零第三方依赖**，Python 3.9+ 标准库即可（开发验证环境为 Python 3.14 / macOS arm64）。

## 快速开始

```sh
# 1) 用内置合成器造一个双声道脉冲样本（也可以直接用你自己的 WAV）
python3 -m wavecache.cli sample /tmp/demo.wav --kind demo --seconds 120

# 2) 构建多级缓存（默认写在 /tmp/demo.wav.wavecache/）
python3 -m wavecache.cli build /tmp/demo.wav

# 3) 启动本地查看器，浏览器打开 http://127.0.0.1:8765/
python3 -m wavecache.cli serve /tmp/demo.wav
```

`serve` 在缓存缺失或失效时会自动重建并在 stderr 说明原因；`build` 是显式离线步骤。
查看器操作：滚轮以光标位置为锚缩放、按住拖动平移、双击放大、`←/→` 平移、`+/-` 缩放、`Home` 全览；
顶部可直接输入起止秒数跳转，右下角状态栏显示当前命中的层级/桶宽或「原始采样直读」。
下方小地图显示全文件概览与当前视口，可拖动导航。

## 命令行

```sh
# 查看缓存层级与校验状态（失效时退出码 2）
python3 -m wavecache.cli info /tmp/demo.wav [--json]

# 任意区间/倍率查询，输出 JSON（归一化到 [-1,1] 的每声道 min/max 列）
python3 -m wavecache.cli query /tmp/demo.wav \
    --start 12.34 --end 45.67 --columns 1600
python3 -m wavecache.cli query /tmp/demo.wav --exact \
    --start 12.0 --end 12.5 --columns 800   # 流式直读原始 PCM 的逐列精确结果

# 自定义缓存位置 / 最细桶宽 / 分块大小
python3 -m wavecache.cli build /tmp/demo.wav \
    --cache-dir /tmp/demo-cache \
    --base-bucket 128 \
    --chunk-frames 16384

# 生成验收用的确定性夹具
python3 -m wavecache.cli sample /tmp/pulses.wav --kind pulses   # 143217 帧非整齐双声道脉冲
python3 -m wavecache.cli sample /tmp/long.wav   --kind long --seconds 240
```

## HTTP API（`serve` 提供，仅绑定 127.0.0.1）

| 路由 | 说明 |
| --- | --- |
| `GET /api/info` | WAV 参数、时长、缓存目录与全部层级（index/span/buckets） |
| `GET /api/peaks?start=<秒>&end=<秒>&width=<列数>&exact=0|1` | 返回 `query` 元数据（绝对帧区间、`mode=cache|raw`、`level`、`span`）与 `channels[].min/max`（归一化浮点） |

查询列与时间的映射始终在**绝对帧轴**上：

```
edge[i] = start_frame + floor((end_frame-start_frame) * i / columns)
```

层级选择取「桶跨度 ≤ 每列帧数」的最粗一级；所有层级都是同一原点（帧 0）上
`base_bucket * 2^l` 的嵌套网格，父桶 = 两个子桶的 min-of-min / max-of-max。
当每列帧数小于最细桶宽（深度放大）或请求 `exact=1` 时，引擎改为分块流式读取
原始 WAV 并逐列精确聚合，内存 O(chunk + columns)。

## 缓存格式与失效语义

```
<wav>.wavecache/
├── manifest.json      # 最后原子写入：源 SHA-256/大小/mtime/inode、音频参数、
│                      #   base_bucket、每级 file/size/sha256/span/buckets
├── level_00.bin       # 32B 头(WVC1/version/level/channels/span/buckets) +
├── level_01.bin       #   桶主序记录：每桶每声道 int32 LE min, int32 LE max
└── ...
```

- **构建原子性**：所有文件先写私有 staging 目录，清单最后落盘并 fsync；
  随后把旧缓存改名备份、staging 原子改名为正式目录，失败自动回滚，成功后清理备份。
  被杀进程留下的 `.*.building-*` 目录不在正式路径上，不影响校验。
- **校验**（`validate_cache`，`info/query/serve` 每次启动/调用前执行）：
  清单可解析且版本匹配 → WAV 头参数（声道/采样率/位深/帧数/编码）一致 →
  源文件大小与全文件 SHA-256 一致 → 每个 level 文件存在、大小一致、SHA-256 一致、
  文件头与清单一致。任一不满足抛出 `CacheMissing`/`CacheInvalid`（CLI 退出码 2，
  服务端不提供旧数据）。
- **半写场景**：截断的 level、改坏的字节、缺文件、写了一半的 manifest 都会被
  哈希/大小/JSON 解析检出。源文件被同尺寸改写且 mtime 被还原时，SHA-256 仍然兜底。

## 内存与性能特征

- WAV 读取与 24-bit 解码、L0 聚合、上层 roll-up 全部流式/分批；
  构建期常驻结构只有当前分块、少量桶累加器和清单元数据。
- 缓存体积约为源 PCM 的 1/16（`base_bucket=128`、min+max、全部层级求和的理论比）。
- 验收实测（Apple Silicon，Python 3.14）：240 s / 48 kHz / 立体声 16-bit
  （43.9 MiB，11,520,000 帧）构建约 0.9 s、18 级缓存 2.75 MiB、
  构建子进程峰值 RSS ≈ 33 MiB（`chunk_frames=4096` 与 `1024` 基本相同）；
  1600 列全览查询约 18 ms。

## 验证

```sh
# 完整验收（合成脉冲双声道 + 非整齐区间 + 失效注入 + HTTP 冒烟 + 4 分钟样本内存）
python3 tests/verify_wavecache.py

# 标准 unittest 套件
python3 -m unittest discover -s tests -p "test_*.py" -v

# 查看器前端语法检查（有 Node 时）
node --check wavecache/web/app.js
```

`tests/verify_wavecache.py` 会在系统临时目录生成全部样本与缓存（不污染仓库），
逐项断言并打印 `PASS/FAIL` 报告，全部通过时退出码 0。覆盖：

1. 多种 `chunk_frames` 下分块原始字节重组、解码样本与整段真值逐点一致；
2. 12 个层级、4484 条桶记录与独立 oracle 精确相等，含 113 帧尾桶；
3. 1 样本脉冲（含尾区）在顶层桶仍保持精确幅度，双声道位置互不串扰；
4. 非整齐区间 `[333,140777)` 在 5 种尺度、4 种列宽下尖峰定位不越界、不跳邻区；
   流式精确查询与朴素逐列计算完全一致；
5. 同尺寸改写（还原 mtime）、追加、截断 level、位翻转、缺文件、损坏/截断 manifest
   全部判失效；`ensure_cache` 可重建并反映新内容；CLI `info` 退出码 2、`query` JSON 正常；
6. 本地 HTTP `/api/info`、`/api/peaks`（缓存与 raw 两种模式）、静态资源与 400/404；
7. 240 s 长样本的功能抽查与子进程峰值 RSS 上限（160 MiB）断言。

## 代码结构

```
wavecache/
  wav.py     # RIFF 解析 + os.pread 分块读取 + 8/16/24/32-bit PCM 解码
  cache.py   # 金字塔构建/roll-up、原子切换、清单、校验、LevelReader
  query.py   # 绝对帧坐标查询、层级选择、缓存映射与 raw 精确 oracle
  server.py  # ThreadingHTTPServer + JSON API + 静态查看器
  cli.py     # build / info / query / serve / sample
  synth.py   # 确定性合成夹具（脉冲双声道、长样本、演示样本）
  web/       # index.html + app.js + styles.css（无第三方依赖）
tests/
  verify_wavecache.py   # 题面五项要求的端到端验收脚本
  test_wavecache.py     # unittest 快速套件
```

说明：`renderer/` 是仓库中已有的通用 Canvas 2D 场景基线，与本工具相互独立；
波形查看器使用自带的轻量 Canvas 绘制代码，不依赖 Node 或任何前端包。
