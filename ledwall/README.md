# ledwall — LED 墙视频布板预览与转包工具

给现场搭建人员在**上墙前**核线序用的本地工具链：把固定帧率视频按 JSON 布板图
转成接收卡视角的逐帧原始 RGB 字节，再从这些字节反演墙面做预览，旋转、首像素、
蛇形扫线、链顺序、颜色序和亮度上限都能在本地复核。

- 只依赖 **Python 3 标准库 + 本机 ffmpeg/ffprobe**，无第三方包、无网络资源
- 转包与回放共用 `ledwall/geometry.py` 同一套正反映射，预览看到的边界坐标
  与字节里的地址必然一致
- 浏览器预览只用 Canvas 2D 画点，所有地址计算在服务端完成

## 目录

```
ledwall/
  geometry.py    板卡几何：90° 倍数旋转、首像素角点、raster/serpentine 扫描，正反映射
  layout.py      JSON 布板图加载与校验（重复占位/越界/链上序号冲突）
  ffmpeg.py      ffprobe 探测 + ffmpeg rgb24 管道解码、无损 AVI 写出
  packetize.py   逐帧转包、逐链亮度/颜色序处理、超限统计、失败位置与成品标记
  reconstruct.py 从字节还原墙面、点击地址解析、纯标准库 PNG 校样
  preview.py     本地 HTTP 预览服务与浏览器页面
  sample.py      自带数字短片与不对称布板例
  __main__.py    命令行入口
tests/           unittest 测试（python3 -I 可直接跑）
```

## 快速开始

```sh
# 1. 生成自带素材：数字短片 sample.avi + 布板图（含一份故意做错的例）
python3 -m ledwall gen-sample demo_assets

# 2. 只校验布板图（错误例会逐条列出重复占位/越界/序号冲突）
python3 -m ledwall validate --video demo_assets/sample.avi \
        --layout demo_assets/sample_layout_invalid.json

# 3. 转包：逐帧原始字节 + manifest 说明文件 + 超限统计
python3 -m ledwall build --video demo_assets/sample.avi \
        --layout demo_assets/sample_layout.json --out build_out

# 4. 浏览器预览（帧回放、板缝网格、点击查板内地址与源图坐标）
python3 -m ledwall preview --out build_out
#    打开 http://127.0.0.1:8765/

# 5. 导出任一帧的墙面校样 PNG
python3 -m ledwall proof --out build_out --frame 7 --png proof7.png

# 6. 单独调整某条链的亮度上限/颜色序（其他链不动）
python3 -m ledwall chain-set --layout demo_assets/sample_layout.json \
        --chain B --brightness-max 100 --color-order RGB
```

## 布板图格式

```json
{
  "wall_width": 48,
  "wall_height": 24,
  "chains": [
    {"id": "A", "brightness_max": 255, "color_order": "RGB"},
    {"id": "B", "brightness_max": 120, "color_order": "GRB"}
  ],
  "receiver_order": ["RC-A", "RC-B"],
  "panels": [
    {
      "id": "P0",
      "x": 0, "y": 0,                  // 板足迹左上角在墙面上的像素坐标
      "sx": 0, "sy": 0,               // 源画面裁剪区左上角
      "panel_width": 16, "panel_height": 8,
      "rotation": 90,                 // 顺时针，必须是 90 的倍数
      "first_pixel": "top-right",     // top-left/top-right/bottom-left/bottom-right
      "scan": "serpentine",           // raster（逐行同向）/ serpentine（蛇形掉头）
      "chain": "A",                   // 所属链
      "chain_position": 2,            // 链上顺序，从 1 起，同链不可重复
      "receiver": "RC-A"              // 接收卡名；一条链只能挂一张卡
    }
  ]
}
```

- 墙面允许存在未铺板区域，预览点击空缺处会明确返回 `covered: false`
- 校验失败时一次性列出**全部**错误：源裁剪区越界、墙面足迹越界、
  墙面像素重复占位、同链 `chain_position` 冲突、引用未定义的链等

## 输出产物（build 目录）

| 文件 | 说明 |
| --- | --- |
| `frames/frame_000000.rgb` … | 固定布局逐帧 rgb24 字节，每帧大小、板/链偏移完全一致 |
| `manifest.json` | **完整成品的唯一标记**。帧数、帧率、每接收卡帧内字节起点与长度、板内顺序、每块板的字节区间与几何参数 |
| `stats.json` | 逐板超限统计：超限帧数、超限像素数、被截断的通道数；另有按帧明细 |
| `build_failed.json` | 仅失败时存在，记录失败帧索引与原因；它在时该目录不会被预览/校样接受 |

manifest 在全部帧落盘后才原子写出，因此中断或素材读断留下的目录不可能被
误识别为完整成品。

## 预览点击会给出什么

墙面任意像素点击后返回：板 id 与几何参数、板内原生坐标 `(u,v)`、板内像素/字节
序号、链与接收卡、链内与整帧字节偏移、对应的**源图坐标**、存储三元组与按链
颜色序还原后的 RGB。地址由服务端同一份几何代码算出，与转包字节同源。

## 亮度与颜色序

- 每条链独立配置 `brightness_max`（0..255）与 `color_order`（RGB/GRB）
- 超过上限的通道被截断到上限，超限像素按板统计到 `stats.json`
- `chain-set` 只重写目标链的字段，其他链保持原值；改后需重新 `build`

## 失败处理

- 素材读断（含 ffmpeg 退出码非零，或容器声明帧数多于实际解码帧数）：
  报告第一个缺失帧的索引，写 `build_failed.json`，不写 manifest
- 解码帧尺寸与布板图声明的素材尺寸不符：在第 0 帧处失败并写明两边尺寸
- 磁盘写出错误同样落失败标记

## 自带素材如何复核三类接线

`sample.avi`（64×48 @10fps，30 帧，无损 rawvideo AVI）包含：

1. **四角像素**：整帧四角白/红/绿/蓝，每块板源裁剪区四角还有 2×2 不同色角标——
   板旋转装错时角标颜色会跑到错误的角
2. **跨板移动竖线**：白线逐帧扫过上排 P0→P1→P2→P3 的四个源裁剪缝，
   首像素方向或链上顺序接错，线在板缝处会断开/翻向
3. **按方向着色的数字**：数字沿矩形路径运动，东青、南黄、西红、北绿，
   蛇形扫线接反时数字行间会镜像
4. 链 B 板内还有纯白亮块，用于核对亮度上限统计与 GRB 颜色序

## 测试

```sh
python3 -I -m unittest discover -s tests -v
```

覆盖：几何正反映射互逆与全部旋转/扫描组合、布板校验各错误类、
ffmpeg 编解码端到端、字节/GRB/亮度统计、回放与点击一致性、
PNG 校样、截断素材的失败标记、预览 HTTP 接口。
