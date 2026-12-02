# examples/ — 程序生成示例与验证证据

这些文件全部由脚本生成，可随时重新生成（无需联网、无第三方依赖）：

```sh
npm run generate   # 生成 library-page.* 与 scales/
npm run verify     # 跑多缩放断言并重新生成 dark/map/compare 与 verification-report.json
```

## 根目录

| 文件 | 说明 |
| --- | --- |
| `library-page.png` | 程序生成的馆藏页示例（1000×1400，RGBA，含透明边距）：黑字白纸标题/正文、`#9aa0a6` 淡色小字、浅底灰字表格、程序化书架照片、深蓝/青绿白字色块、红色馆藏章、多处区域交叉（含三方重叠） |
| `regions.json` | 与上图配套的区域标注（schema `library-darkify/regions@1`，8 个区域，坐标一致） |
| `library-page-dark.png` | 引擎转换结果：文字区深色化 + 对比增强，photo/keep 区域原像素保留，Alpha 保留 |
| `library-page-map.png` | 处理区域图：区域编号徽标、类型配色、交叉斜线、低对比琥珀瓦片、坐标网格与图例 |
| `library-page-compare.png` | 三联证据图：原图 ｜ 深色预览 ｜ 处理区域图 |
| `verification-report.json` | `npm run verify` 的完整结果：scale 1/2/3 每项断言、对比度指标、边缘平滑指标、外部 PNG 编码器兼容检查 |
| `external-ffmpeg.png` / `external-ffmpeg-dark.png` | 若本机有 ffmpeg，由 `testsrc` 生成的外部编码器 PNG 及其转换结果，用于检验自带 PNG 解码器 |

## scales/

`library-page-s{1,2,3}.png` 与 `regions-s{1,2,3}.json`：同一版面在 1×/2×/3×
缩放级别（1000×1400、2000×2800、3000×4200）下的输入与区域（坐标、羽化、
字号同步缩放）。`tests/verification.test.js` 对三个级别执行相同的 13 项断言。

## realistic/

由 `../scripts/make-realistic-fixture.swift`（macOS + Swift/AppKit，可选）
生成的**真实中文排版**样张 `page.png`（1200×1600，CoreGraphics 编码，透明圆角）
与坐标一致的 `regions.json`；`page-dark.png`、`page-map.png`、`report.json`
由 CLI 转换生成，用于在真实字体文本上目视确认淡色小字/灰阶表格可读性与
交叉优先级效果。重新生成：

```sh
swift ../scripts/make-realistic-fixture.swift "$PWD/realistic"
node ../scripts/convert-cli.mjs --input realistic/page.png --regions realistic/regions.json \
  --output realistic/page-dark.png --map realistic/page-map.png --report realistic/report.json
```
