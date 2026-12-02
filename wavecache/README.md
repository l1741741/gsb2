# wavecache — 离线多级波形缓存工具

把几秒到几分钟的 PCM WAV 做成**可滚动、可任意区间/倍率查询**的多级波形缓存。
解决两个痛点：

- 每次拖动都重读整个 WAV —— 缓存按桶（bucket）随机读取，查询只读覆盖区间的少量记录；
- 缩到很小时短尖峰被平均掉 —— 每一级都保存每声道的 **min/max 包络**，
  单样本脉冲在任意粗的级别都不会消失；尾部不足一组的桶照样保留。

零第三方依赖：Python 标准库实现；查看器是原生 ES Module + Canvas 2D，无构建步骤。

## 目录

```
wavecache/            Python 包
  wavio.py            RIFF/PCM 解析、分块读取、任意帧区间精确读取、SHA-256
  store.py            多级缓存二进制格式、完整性校验、级别选择与区间查询
  builder.py          流式建塔（level 0 直读 PCM，高级别逐级聚合）、原子发布
  synth.py            合成脉冲双声道/长样本素材生成器（验证用）
  server.py           本地 HTTP 服务：静态查看器 + JSON API + 重建
  cli.py              build / verify / query / serve / info 命令
viewer/               本地 Canvas 查看器
  index.html / styles.css / app.js / wave.js
  test/wave.test.js   坐标/缩放/绘制逻辑的 Node 单测（11 项）
tests/
  test_wavecache.py   Python unittest（20 项，含进程内 HTTP 全链路）
scripts/
  make_fixtures.py    生成合成脉冲素材
  validate.py         端到端验收（28 项检查 + 内存测量 + 服务失效/重建）
```

## 快速开始

要求 Python 3.9+（开发验证环境为 Python 3.14，仅标准库）；查看器测试需要 Node 20+。

```sh
# 1) 生成合成素材（也可以直接用你自己的 WAV）
python3 scripts/make_fixtures.py tmp/wvc-demo

# 2) 构建多级缓存（默认在 WAV 旁边生成 <wav>.wavecache/）
python3 -m wavecache.cli build tmp/wvc-demo/pulse_stereo.wav

# 3) 校验缓存完整性 + 源文件签名
python3 -m wavecache.cli verify tmp/wvc-demo/pulse_stereo.wav --strong

# 4) 命令行任意区间查询（JSON），--pixels 是目标像素预算
python3 -m wavecache.cli query tmp/wvc-demo/pulse_stereo.wav \
    --start 0.279 --end 0.281 --pixels 200

# 5) 启动本地查看器（默认 http://127.0.0.1:8765/）
python3 -m wavecache.cli serve tmp/wvc-demo/pulse_stereo.wav
```

`serve` 启动时若缓存缺失/损坏/源文件已变，会自动重建。浏览器打开终端打印的
`http://127.0.0.1:<port>/` 即可：滚轮以光标为锚点缩放、拖拽平移、
顶部可直接输入任意起止秒数与倍率，跨级别时同一时间位置不会跳到邻区。

## 缓存格式

缓存是一个目录 `<wav>.wavecache/`：

```
manifest.json                 # 源文件签名 + 每级文件的 size/sha256（最后写入）
levels/level_00.bin           # 桶宽 base_bucket_frames（默认 128 帧）
levels/level_01.bin           # 桶宽 256
levels/level_02.bin           # 桶宽 512 ... 每级 ×2
...
```

每个 `.bin` 是 44 字节定长头（magic `WVC1`、版本、级别、声道数、采样率、
总帧数、桶宽、桶数、记录步长）后跟定长记录；每条记录对每个声道存
两个 float32：`(min, max)`。桶 `b` 覆盖**以帧 0 为原点的绝对网格**
`[b*w, min((b+1)*w, total_frames))`，末桶长度不足 `w` 时照常写入。

关键性质：

- **尖峰保留**：高级别桶由两个低级别桶聚合，`min = min(子min)`、
  `max = max(子max)`。一个 1 样本满幅脉冲所在桶的极值一路传到最粗级别。
- **跨级不跳区**：所有级别共享帧 0 原点、宽度严格倍增且网格嵌套；
  查询一律使用绝对帧区间，级别切换只改桶粒度，不改时间坐标。
- **尾部不丢**：桶数 `ceil(total/w)`；level 0 的最后一个残块、
  每级聚合的最后一个残组都单独成桶，并有精确帧数可核验。

## 查询与级别选择

API（`serve` 提供）：

```
GET /api/info
GET /api/envelope?start_frame=<int>&end_frame=<int>&pixels=<int>
                 （或 start=<秒>&end=<秒>）
POST /api/rebuild
```

选择规则（整数运算，无浮点边界误差）：设区间跨度 `span`、像素预算 `P`，
在所有满足 `bucket_width * P <= span` 的级别中选**最粗**的一级；
若基础级都不满足（缩得比每桶还细），则走 **PCM 直读**路径，
把区间流式分箱成至多 `P` 个精确 min/max 点。

返回的 `points` 严格平铺请求区间：首点 `t0=start`、末点 `t1=end`、
相邻点首尾相接。缓存路径中，与查询边界相交的两个边缘桶会**回读 PCM
精确计算裁剪段**的 min/max（源文件可读时），因此每个返回点都可用直接
解码的 PCM 逐点核对（验收中 5727 个点全部一致，容差 2e-6）。

## 失效识别（不返回错误旧结果）

三层防护：

1. **原子发布**：构建先写 `<cache>.tmp-<pid>/`，`manifest.json` 最后落盘，
   再把旧缓存改名 `.old`、新目录 rename 到位、删除旧目录。中断的构建只
   留下无人读取的 tmp 目录或完好的旧缓存。
2. **缓存完整性**：`manifest` 记录每个 level 文件的字节数与 SHA-256；
   打开缓存时校验头字段、精确文件大小与校验和。截断/翻转/缺文件/
   半个 manifest 都会抛 `CacheInvalid`。
3. **源文件签名**：manifest 记录源 WAV 的绝对路径、`size`、
   `mtime_ns`、`ino` 与整文件 SHA-256（构建时流式计算）。
   - 每次查询做廉价 `stat` 比对，不一致即 `SourceChanged`，
     `query()` 默认拒绝出数；HTTP 返回 **409 `source_changed`**。
   - `wavecache verify --strong` 重新流式哈希整个源文件，可识破
     连 mtime 都被还原的篡改。
   - 查看器收到 409 会显示失效横幅与「重建缓存」按钮，调用
     `POST /api/rebuild` 后自动刷新。

## 内存约束

- 读取 WAV 按 `--chunk-frames`（默认 65536 帧）分块，解码缓冲区
  约 `chunk_frames × channels × 4` 字节；16-bit 源的原始字节块更小。
- level 0 用跨步 `array` 切片 + 内建 min/max 逐桶计算；高级别流式读取
  上一级定长记录、成组聚合；level 文件带 1 MiB 缓冲写入，不全量驻留。
- 验收实测：120 秒 / 48 kHz / 立体声 / 22 MiB WAV，构建峰值 RSS
  **约 34 MB**（默认块与 8192 帧小块均如此），耗时约 0.8 s。

## 验证

```sh
# Python 单元测试（20 项：格式、对齐、金字塔、尾部、45 组区间×像素 oracle、
# 跨级锚定、三类损坏、分块确定性、CLI、进程内 HTTP 409/重建）
python3 -m unittest discover -s tests -v

# 查看器纯逻辑测试（11 项：坐标映射、锚点缩放跨级不漂移、拖拽钳制、绘制契约）
(cd viewer && npm test)

# 一键端到端验收（合成脉冲双声道 + 非整齐区间 + 120s 长样本 + 内存 + 服务链路）
python3 scripts/validate.py
```

最近一次验收结果：**28/28 checks passed**；Python 20 项、Node 11 项全绿。
证据要点：

- 已知帧 `12345` 的 L 声道 +1 单样本脉冲、`20000` 的 R 声道 -1 单样本脉冲
  在全部 5 个级别对应桶中极值达标且声道互不串扰；
- 9 个非整齐区间 × 5 种像素预算共 45 次查询、5727 个点与 PCM 参考逐点一致；
- 截断 level 文件 / 翻转字节 / 删 manifest / 源文件改写均被识别；
- 运行中的服务在源文件被替换后返回 409，重建后新标记脉冲可查；
- 120 s 长样本中 11 个非对齐脉冲全部在精确帧/声道恢复。

## 支持范围与限制

- 容器：RIFF/WAVE；编码：PCM 8/16/24/32-bit 整数、WAVE_FORMAT_EXTENSIBLE
  包裹的 PCM，以及 32-bit IEEE float（同归一化约定）。
- 多声道（>2）按交错帧处理，时间轴天然对齐；查看器默认按声道分 lane 绘制。
- 服务仅绑定 `127.0.0.1`，无鉴权、无外部网络依赖；这是本地离线工具，
  不提供音频播放（播放可由系统播放器完成，缓存只负责波形）。
- 缓存与源文件通过绝对路径 + 签名关联；移动/重命名 WAV 后请重新 build
  （或用 `--cache-dir` 指定固定缓存位置）。
