# wavchannels — 六声道 WAV 通道核对与重排

放映前核对六声道 WAV 有没有接错声道。工具**离线**工作，只读写本地文件；
不依赖 ffmpeg/sox，也不联网。核心原则：**不猜**。

## 为什么需要它

目录里常见“码流不带布局标签”的六声道 WAV（`WAVE_FORMAT_PCM` 或
`WAVE_FORMAT_EXTENSIBLE` 但 `dwChannelMask = 0`）。这类文件只有“六个声道”，
没有告诉他们各是什么。看到六个声道就按默认顺序处理，是接错声道的常见来源。
本工具把“已验证的映射”与“文件声明的布局”分开记录，只在两者都被明确时才写回。

## 命令

```sh
node bin/wavchannels.js inspect  <输入.wav> [--mapping "0:FL,1:FR,..."] [--json] [--no-hints]
node bin/wavchannels.js plan     <输入.wav> [--mapping "..."]
node bin/wavchannels.js export   <输入.wav> --out <输出.wav> [--mapping "..."] [--force-md5 AAAA]
node bin/wavchannels.js prelisten <输入.wav> --out <预听.wav> [--mapping "..."] [--start 0 --duration 8] [--no-tones]
node bin/wavchannels.js probe    --out <测试音.wav> [--layout FL,FR,FC,LFE,BL,BR] [--channels 6]
```

`npm test` 跑单元测试与 CLI 端到端测试；`npm run demo` 在 `out/` 生成合成
样例并打印核对过程。

### 映射写法

| 写法 | 含义 |
| --- | --- |
| `"FL,FR,FC,LFE,BL,BR"` | 按文件内声道顺序，给每个声道标实际声道名 |
| `"0:FL,1:FR,2:FC,3:LFE,4:BL,5:BR"` | 显式给出文件声道序号，防止串行 |
| `"FL->FR,FR->FL,FC,LFE,BL,BR"` | 左边是文件声明、右边是核对结果 |

已知标签：`FL FR FC LFE BL BR FLC FRC BC SL SR TC TFL TFC TFR TBL TBC TBR`
（别名 `L R C SW LS RS` 等会规范化为标准标签）。

## 行为约定

1. **接受声明布局或显式映射，否则标记未知。**
   - 只有 `WAVE_FORMAT_EXTENSIBLE` 且 channel mask 能**恰好**命名全部声道时，
     头部才算“已声明布局”。
   - 无标签、mask = 0、mask 位数与声道数不符，一律 `布局: 未知`。
   - 未知布局且没给 `--mapping` 时，`inspect` 照常报告，`export`/`prelisten`
     直接拒绝，不写任何文件。

2. **峰值、电平、长静音逐声道独立测量；相关/反相只是线索。**
   - 每声道报告 peak dBFS、RMS dBFS、波峰因数、削波帧、峰值位置。
   - 长静音按 `-80 dBFS / 0.5 s` 阈值报告，并区分“数字零”和“低于阈值”。
   - 相关系数矩阵与反相/延时分析标记 `hintOnly: true`，只打印不采用。
   - **静音声道不会被认定为 LFE**；缺省布局里 LFE 的位置来自声明或人工映射，
     不来自电平。整段静音的声道会单独列出并提醒按布局/人工确认。

3. **按核对映射导出副本，保留帧数与采样格式。**
   - 输出按标准 speaker-mask 顺序写入，并显式声明 channel mask，
     副本不会再是“六个声道随便排”。
   - 8/16/24/32-bit PCM 与 32/64-bit IEEE float 原样保留；重排走**字节拷贝**，
     不做解码重量化。
   - 重复目标、重复声道、越界索引、缺声道、截断 data 块都会报错并停止；
     源路径与输出路径相同也拒绝。
   - 写盘后对**磁盘上的文件**逐帧逐字节自检：输出声道必须等于映射指定的源声道。
   - `--force-md5` 让操作者把看到的源文件 MD5 一并给出，不匹配就不写。

4. **预听段。**
   - `prelisten` 从核对后的映射取前几秒，输出布局按映射顺序。
   - 默认先插入“识别音头”：**逐声道依次播放**（同一时刻只有一个声道有声，
     避免重叠铃声听不清），声道序号 = 响铃次数 + 1，音高随序号升高
     （0→1 声 220 Hz … 5→6 声 740 Hz），然后才是节目音频；
     报告会给出每路起始时刻与节目开始时刻。
   - 预听段默认沿用源的位深（float 源回退到 32-bit PCM），可用
     `--bits-per-sample` 覆盖。
   - `probe` 生成纯测试音文件，同样是逐声道依次播放，便于在放映厅逐路辨认。

5. **合成样例验证。**
   - 测试使用确定性合成六声道素材：每声道音高/幅度不同，4 号声道中段长静音，
     3 号与 5 号互为反相。
   - 覆盖交换 FL/FR 后逐样本正确、反相线索出现但不当成映射、
     源文件 MD5/字节/时间戳不变、各采样格式导出保真、CLI 拒绝路径。
   - 另用 ffmpeg 独立复核：交换后输出第 1 路样本与源第 2 路**逐字节相同**，
     输出第 2 路与源第 1 路相同，对照组（同路）不同。

## 限制

- 只支持 RIFF/WAVE 的 PCM 与 IEEE float；RIFX/RF64 明确拒绝。
- `inspect` 的相关系数与延时搜索是有界近似，只用于提示，不是测量级分析。
- 导出副本的布局由“核对后的目标标签”决定，不会盲目沿用源文件的声明；
  若两者不一致，报告会逐条列出差异。
