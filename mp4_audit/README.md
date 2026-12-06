# mp4_audit — MP4 逐样本查验命令（对照剪辑表找片头错位）

展映机器上的短 MP4，片头实际画面与剪辑表记录的帧号差几格时，用本工具直接解析
**普通、非分片、单视频轨** MP4 的容器盒子，产出以**原始整数刻度**表示的逐样本报告
和 CSV，用来区分两种成因：

1. **文件里的显示顺序变了** —— `ctts` 合成偏移（B 帧重排）使 PTS 顺序不同于
   `stts/stsz/stco` 的样本表（解码）顺序；
2. **剪辑表在轨道开头留了空档 / 裁了前几帧 / 切进样本中间 / 同一源段重复** ——
   `moov/trak/edts/elst` 编辑表把影片时钟映射到轨道媒体时钟，包含空段（empty edit）
   与 `media_time` 偏移。

纯 Python 标准库实现，无需安装依赖；生成测试样本需要本机 `ffmpeg`（仅生成夹具用，
查验本身不依赖 ffmpeg；`ffprobe` 仅在测试里做可选交叉核对）。

## 一条命令复查全部测试场景

```bash
python3 mp4_audit/test_mp4_audit.py
# 或
bash mp4_audit/run_check.sh
```

该命令会自动用本机 ffmpeg 生成 `fixtures/` 下的短样本（已存在则复用），运行 29 项
断言（三种规定场景 + 负例 + ffprobe 交叉核对），最后打印
**「整数刻度 / 偏移复查表」**，逐条给出期望与实测的 timescale、PTS 整数序列、
编辑映射和越界样本。退出码 0 即全部通过。

也可以只重新生成样本：

```bash
python3 mp4_audit/make_fixtures.py          # 复用 .cache 里的 ffmpeg 源
python3 mp4_audit/make_fixtures.py --regen  # 强制重新用 ffmpeg 编码
```

## 直接查验真实文件

```bash
# 默认按显示时间(PTS)排序的终端报告, 并在视频旁写出 <名>.samples.csv
python3 mp4_audit/mp4_sample_report.py /path/to/clip.mp4

# 按解码/样本表顺序查看; 指定 CSV 路径
python3 mp4_audit/mp4_sample_report.py inspect clip.mp4 --view decode --csv clip.samples.csv

# 查询影片时间区间 [A, B)（右端开）内实际展示到的样本
# 数字默认是 mvhd 影片时钟整数刻度; 带 s 后缀按秒解释
python3 mp4_audit/mp4_sample_report.py clip.mp4 --query 3000:13000
python3 mp4_audit/mp4_sample_report.py clip.mp4 --query 0:0.5s --csv q.csv

# 一批文件; --csv 给目录时每个文件输出 <stem>.samples.csv
python3 mp4_audit/mp4_sample_report.py a.mp4 b.mp4 --csv ./csv_dir/
```

`inspect` / `report` / `check` 动词可写可不写（`... mp4_sample_report.py inspect x.mp4`
与 `... mp4_sample_report.py x.mp4` 等价）。

## 报告里有什么

- **文件/轨道**：文件大小、`ftyp` 品牌、`mvhd` 影片刻度与时长、`mdhd` 轨道刻度与时长、
  视频轨 track_id / handler / 编码 fourcc、样本数、关键样本（`stss`，1-based）、
  `ctts` 版本（无表 / v0 无符号 / v1 带符号）、块偏移表类型（`stco`/`co64`）、
  `mdat` 媒体数据范围。
- **偏移校验**：按 `stsc + stco/co64 + stsz/stz2` 把每个样本定位到文件偏移，
  逐个检查 `[offset, offset+size)` 是否落在某个 `mdat` 载荷区内；越界时点名样本号、
  偏移、字节数、结束位置与媒体范围。
- **剪辑表映射**：每条 `elst` 段给出影片区间（`mvhd` ticks）、段长（刻度+秒）、
  `media_time`（`mdhd` 有符号整数，`-1` 为空段）、速率原始 16.16 值与换算后的源窗口。
  无 `elst` 时使用隐式 identity 映射（`media_time=0, rate=1`，时长取 `mvhd.duration`）。
- **诊断结论**：PTS 显示次序是否等于解码次序、ctts 偏移范围、片头连续空段长度
  （并按首样本时长折算“几格”）、每个切点是整帧边界还是切进样本内部（半段）、
  同一源区间被多次引用的样本、未被选入成片但仍保留在报告/CSV 中的样本。
- **逐样本表**：样本号（= 解码/表顺序，1-based）、显示名次、关键标记 `K`（`!` 偏移越界）、
  文件偏移、字节数、`DTS`、`ctts偏移`、`PTS`、`PTS+duration`、成片状态、
  每个编辑段对应的影片时钟映射（半段标 `*半段`，多次出现分号列出）。
- **区间查询表**：命中的每个“样本×编辑段”给出查询内可见影片区间、反算的媒体可见区间、
  样本原始显示范围、是否编辑半段及切点侧（`start`/`end`/`both`）。

### 整数刻度与映射公式（可回算）

所有时间列都是盒子里的**原始整数刻度**，不做浮点取整：

```
DTS_i   = stts 各段 sample_delta 按样本展开的累计值（首样本 DTS = 0）
CTTO_i  = ctts 条目展开；无 ctts 时为 0；ctts v0 为 u32，v1 为 i32（带符号）
PTS_i   = DTS_i + CTTO_i
样本显示区间 = [PTS_i, PTS_i + duration_i)        # 左闭右开
```

速率恰为 1.0（`media_rate == 0x00010000`）的编辑段 e：

```
影片段 [m0, m1)                 m0 = 各段 segment_duration 累计, m1 = m0 + dur
源窗口 [t0, t1)  (mdhd 刻度)    t0 = media_time;
                                t1 = t0 + dur * media_timescale / movie_timescale
影片↔媒体线性映射(精确分数 Fraction):
    t(m) = t0 + (m - m0) * media_timescale / movie_timescale
    m(t) = m0 + (t - t0) * movie_timescale / media_timescale
空段(media_time = -1)不映射任何样本, 只占据影片时钟空档。
```

查询区间 `[Q0, Q1)` 为右端开：样本展示段与查询交集非空即命中；起点恰等于 `Q1`
的样本排除，终点恰等于 `Q1` 的样本仍完整计入。样本与编辑源窗口的重叠若小于其
原始显示区间，即“半段样本”，报告同时给出原始范围与可见范围。

### CSV 列（UTF-8 BOM，Excel 可直接打开）

一行 = 一个**样本 × 编辑段映射**；未入选样本各占一行（`film_used=false`）。
主要列：`sample_index / decode_rank / presentation_rank / is_key / codec_fourcc /
media_timescale / movie_timescale / dts_ticks / duration_ticks / ctts_offset_ticks /
ctts_version / pts_ticks / pts_seconds / dts_seconds /
sample_media_start_ticks / sample_media_end_ticks / file_offset / byte_size /
chunk_index / offset_in_chunk / offset_in_media / range_flags / film_used /
edit_index / edit_kind / edit_movie_start_ticks / edit_movie_end_ticks /
edit_media_time_ticks / edit_rate_raw_16_16 / occ_media_start|end_ticks /
occ_movie_start|end_ticks / partial_by_edit / cut_side /
query_movie_start|end_ticks / query_media_start|end_ticks`。

秒数列仅为阅读方便；**对照剪辑表请一律使用 `*_ticks` 整数列**，除以对应
`*_timescale` 即得秒，可无损回算。

## 退出码与拒绝原因

| 退出码 | 含义 | stderr 机器判读行 |
|---|---|---|
| 0 | 报告与 CSV 正常生成 | — |
| 1 | 用法错误 / 文件不存在 / IO 错误 | `MP4_AUDIT_REASON code=IO_ERROR` 等 |
| 2 | 不支持的形态：分片 MP4、0 或 >1 条视频轨、elst 速率非 1.0 | `code=FRAGMENTED_MP4` / `MULTIPLE_VIDEO_TRACKS` / `NO_VIDEO_TRACK` / `UNSUPPORTED_EDIT_RATE` |
| 3 | 盒子/表截断或结构损坏（声明长度越界、计数不一致等） | `code=TRUNCATED_TABLE` / `MALFORMED_BOX` / `MISSING_MOOV` |
| 4 | 报告已生成且 CSV 已写出，但有样本偏移超出 mdat 媒体范围 | 摘要列出越界样本，CSV `offset_in_media=false` |

退出码 2/3/1 时**不会写出 CSV**（若指定的旧 CSV 已存在也不会被覆盖），避免得到
“看似完整”的报告。

## 测试夹具（`fixtures/`，由 `make_fixtures.py` 生成）

公共源：ffmpeg `testsrc2`，12 帧、30fps、`-g 6 -bf 2`、
`-video_track_timescale 30000`，故每帧 `duration=1000` ticks，关键样本为
1-based `#1,#7`；装配器复用真实 H.264 的 `stsd/avcC` 与样本字节，只重写时间/块/
编辑表，因此文件仍可被 ffprobe 解析。`manifest.json` 记录全部期望值。

| 文件 | 覆盖点 | 关键整数 |
|---|---|---|
| `case_order.mp4` | 显示顺序≠解码顺序；`ctts v1` 带符号偏移 | 偏移 `[0,2000,-1000,-1000,1000,-1000]×2`；PTS 次序 `1,3,4,2,6,5,7,9,10,8,12,11` |
| `case_intro_gap.mp4` | 片头空段 + 裁掉前 2 帧 + 开边界查询 | 空段 `[0,3000)`；e1 `media_time=2000` 映射 `[3000,13000)`；`0:3000` 零命中，`0:4000` 命中 #3 |
| `case_midcut.mp4` | 切进样本中间 + 同源区间多次出现 | e0 `media_time=2500` 切 #3 `[2000,3000)`，可见 `[2500,3000)`→影片 `[0,500)`；#3/#4/#5 各出现 2 次 |
| `case_native_ffmpeg.mp4` | 未经脚本改写的 ffmpeg 原生文件 | `mvhd=1000 / mdhd=30000`；`ctts v0` 正偏移；elst `media_time=2000,dur=400`，映射源窗 `[2000,14000)` |
| `case_no_edit.mp4` | 无 elst 的隐式映射 | 隐式 edit `[0,12000)` |
| `case_co64.mp4` | `co64` 64 位块偏移表 | 偏移与样本定位全部一致 |
| `case_multichunk.mp4` | 每样本一个块（`stsc spc=1` + `stco` 12 项） | 12 个块偏移按 `stsz` 连续，样本定位逐一吻合 |
| `case_bad_offset.mp4` | 块偏移越界点名样本 | `stco+64` → 仅 #12 `offset=8529 end=8777` 超出 `mdat[799,8713)`，退出码 4 |
| `case_bad_rate.mp4` | 不支持的剪辑速率 | elst rate=`0x00020000`(2.0) → 退出码 2 |
| `case_fragmented.mp4` | 分片 MP4（`frag_keyframe+empty_moov`） | 含 `moof/mvex` → 退出码 2 |
| `case_multi_video.mp4` | 两条视频轨 | → 退出码 2 |
| `case_truncated.mp4` | 文件头截断 160 字节 | moov 声明越界 → 退出码 3 |

测试中的 ffprobe 交叉核对证明：`case_order` 与原生文件的 packet PTS 整数序列与
本工具计算完全一致；`case_intro_gap` 默认（应用 elst）后 ffprobe 输出的帧 PTS 集合
恰为 `{3000,4000,…,12000}`，与本工具的影片时钟映射一致。

## 排查展映错位的建议用法

1. 先对问题文件跑默认报告，看 `[诊断]` 三条结论：
   - 若“显示顺序≠解码顺序：是”且 ctts 偏移非 0 → 剪辑表若按样本表/帧序记账，
     错位来自重排；用 `--view present` 的 `显示名次` 列把表记帧号换算成实际画面样本号。
   - 若“轨道开头存在剪辑空段：N ticks ≈ K 格” → 剪辑表在轨道开头留了空档，
     实际片头整体后移 K 格；用 `--query 0:<首个画面时刻>` 可验证空档内零样本。
   - 若有“切进样本 #k 中间（半段样本）” → 剪辑点落在帧内，按报告给出的
     `可见媒体范围/原始范围` 与剪辑表的时间码核对半格偏移。
2. 用 CSV 在后期软件/表格里按 `presentation_rank`、`occ_movie_start_ticks`
   筛选排序，与剪辑表的帧号列逐格对账；时刻换算统一用 `ticks / timescale`。
3. 对一批文件循环调用即可（或把多个路径一次传入，CSV 用 `--csv 目录`）。

## 目录结构

```
mp4_audit/
├── mp4_sample_report.py   # 查验命令(解析 + 分析 + 报告 + CSV + 查询), 纯标准库
├── make_fixtures.py       # 本机 ffmpeg + 盒子装配, 生成全部短样本与 manifest
├── test_mp4_audit.py      # 一条命令的端到端断言 + 整数刻度复查表
├── run_check.sh           # bash mp4_audit/run_check.sh
├── README.md
├── .gitignore
└── fixtures/              # 生成的样本与 manifest.json(.cache/ 为 ffmpeg 中间源)
```

## 范围与限制

- 仅支持 **ISO BMFF 普通（非分片）MP4、恰好一条 `handler_type=vide` 视频轨**；
  音频轨、其它轨道不影响（视频轨唯一即可）。
- 编辑段仅支持速率 **1.0**；变速编辑、分片（`moof/trun`、`mvex`）、
  `stz2` 以外的罕见位宽（已支持 4/8/16 位 `stz2`）等会明确报错。
- 时间映射使用精确分数运算；当 mvhd 与 mdhd 刻度不成整数倍时，终端/CSV 的
  影片刻度可能显示为 `n/d` 分数（夹具统一用 30000/30000 避免），样本自身的
  DTS/PTS/偏移始终是原刻度整数。
- 工具只解析容器表并做范围校验，不解码视频、不验证码流内部 NAL 与表的一致性。
