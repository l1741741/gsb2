# tiletool — 离线透明 PNG 瓦片生成与校核

针对宽幅透明扫描图（RGB / RGBA，本地 PNG）的离线瓦片金字塔工具。纯 Python
标准库实现（`zlib` 解压、自写 PNG 编解码），不依赖 Pillow / numpy / 网络。

## 快速开始

```sh
cd repo
python3 -m tiletool demo                 # 自检场景（见文末第 6 节），PASS/FAIL
python3 -m tiletool build IMAGES... -o OUT -s 256 -m 0 --verify
python3 -m tiletool verify OUT/IMGNAME
python3 -m tiletool query OUT/IMGNAME --level 2 --x 1000 --y 800 --width 600 --height 400
python3 -m unittest discover -s tests    # 30 个测试
```

- `-s/--tile-size`：瓦片边长（默认 256）。
- `-m/--overlap`：每个瓦片四周额外多存的重叠像素（默认 0）。
- `build` 每张图一个独立子目录，另写 `OUT/build-report.json`；`--verify` 会逐张
  与源图重算的整层比对。
- 单张图构建失败时，其 `manifest.json` 仍会写出，含 `"complete": false`、
  `completed_levels` 与 `failures`（层级/瓦片路径/消息），便于定位。

## 目录与产物

```
OUT/
  build-report.json            每张图的状态、失败图片与层级
  <image-stem>/
    manifest.json              源图信息、层级表、每片坐标/尺寸/范围
    L0/r_c.png  L1/...          row_column；L0 为原始分辨率
```

`manifest.json` 每一层记录：`index`、`width/height`（层尺寸）、`scale`
（层像素 → 源像素的连续映射 `x_src = x_level * source.width / level.width`）、
`columns/rows`、`origin`（层原点 `(0,0)`，y 向下）、`tile_size`、`overlap`。
每片记录：

| 字段 | 含义 |
| --- | --- |
| `path` | `L{level}/{row}_{column}.png` |
| `origin` | 该文件左上角在**层坐标**中的位置（即 `file_rect` 的 x/y） |
| `file_rect` | 文件实际像素范围（正文 + 重叠，已裁到层边界） |
| `content_rect` | 正文范围（拼图只取这一块） |
| `overlap_margins` | `left/top/right/bottom` 四边重叠像素数 |

坐标约定：层与文件的原点都在左上角，x 向右、y 向下；源图坐标同向。任意
源坐标矩形都通过连续比例映射到层矩形，再与 `content_rect` 求交得到覆盖瓦片。

## 需求对照

1. **层级与覆盖范围**：层级 0 为原图，之后每层按 `ceil(W/2^n)`、`ceil(H/2^n)`
   逐层减半，直到整幅能放进一片（`L{N}/0_0.png`）。最右/最下的瓦片 `content_rect`
   取真实剩余像素；奇数宽高因 ceil 与面积权重收尾在源边界，缩小后仍覆盖完整图幅
   （如 151×103 → 76×52 → 38×26，151/76/38 均无缺口列）。
2. **索引与回拼**：`query` 用源坐标矩形查指定层的覆盖瓦片；`stitch_source_rect`
   按 `content_rect` 按实际尺寸拼回，可直接与整层渲染结果逐像素比对。
3. **透明与接缝**：缩小全程以 **alpha 预乘** 做面积加权，透明像素里残留的 RGB 权重
   恒为 0，不会染到半透明笔触边缘；输出 alpha 低于阈值时写 `(0,0,0,0)`，不留残色。
   每片都**直接从源图**按全局权重渲染，因此
   `瓦片像素 == 整层渲染结果的同矩形裁剪`（逐位一致），斜线跨瓦片时接缝完全一致。
4. **重叠**：`-m` 为每片四周多存的像素数（裁到层边界，不外扩源图）；文件记录
   `file_rect` 与 `content_rect`，校核拼图只取正文。外缘片子的重叠只朝向图内，
   不会虚构源图之外的内容。
5. **批量与容错**：多张图分别输出；某张图读取失败（非 PNG/截断/CRC 错误）或写入
   失败时，**保留原图**与已完成目录，`build-report.json` 与 `manifest.json` 记录
   失败图片、层级与消息，其余图片继续处理，进程退出码 1。查询矩形完全在图外返回
   空（CLI 退出码 3），跨边界时裁剪到实际图幅。
6. **验收图**：`python3 -m tiletool demo` 生成 151×103 的 RGBA 图（两边都不能被
   瓦片边长 48 整除），内含透明像素中残留的品红 RGB、半透明抗锯齿斜线、四边标记块；
   自检整层像素、最右下的一片、跨四片查询，并校验图外查询为空。

## 验收图重现

```sh
python3 -m tiletool demo --json       # 全部检查项，temp 目录自动清理
python3 -m tiletool demo --keep       # 保留生成的 PNG 与瓦片目录，打印路径
```

`--json` 输出含 `source`、`output_dir`、`levels`、`steps`（每项 `ok` 或差异详情）、
`bottom_right_tile`（最右下片的 `content_rect`/`file_rect`/实存尺寸）、`query`
（跨四片的源矩形、命中的 4 个 `L1/*.png`、回拼尺寸与整层一致）、
`outside_query`（空结果）、`reproduce`（等价 CLI 命令）。`--keep` 后可手工复核：

```sh
python3 -m tiletool verify <output_dir>
python3 -m tiletool query <output_dir> --level 1 --x 80 --y 80 --width 30 --height 20 \
    --stitch q.png
```

`query` 打印每个命中片的 `content/file/origin/margins`，`--stitch` 写回拼 PNG。
最右下片在 L0 为 `L0/2_3.png`（正文 7×7 像素、文件 13×13，含 6px 重叠且不越界）；
跨四片查询在 L1 命中 `L1/0_0.png L1/0_1.png L1/1_0.png L1/1_1.png`，回拼 16×11
与整层同区域逐位一致。

## 限制与说明

- 输入仅支持 PNG（非交错与 Adam7；颜色类型 0/2/3/4/6，位深 1/2/4/8/16，含
  `tRNS`）。瓦片按源图位深写回：8-bit 源写 8-bit RGB/RGBA，16-bit 源写 16-bit。
- 缩小时取面积平均（box/area），不是浏览器 `image-rendering` 的双线性；浏览端
  放大时由 GPU 做插值，本工具只保证“瓦片 = 整层裁剪”的服务端一致性。
- 纯 Python 逐像素实现，适合离线批处理；800×600 RGBA 构建约 0.4 s，超大幅面
  建议按需选择瓦片尺寸并利用 `verify --whole-level-limit` 限制整层内存。
- 文件按 `L{level}/{row}_{column}.png` 命名，`manifest.json` 是唯一权威索引。
