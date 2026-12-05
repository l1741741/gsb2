# AlphaProof —— 透明孔贴图 WebGL 远景校样页

面向叶片 / 铁网这类**带透明通孔 + alpha test** 材质的本地调图工具。解决两个典型现象：
镜头拉远后轮廓还在、细孔却被平均 alpha 「封上」；换一张贴图又整片变稀。

页面把同一张 RGBA PNG 生成两条逐级降采样链，在**同一机位、同一阈值**下左右并排：

- **普通缩小版**：ceil 对半成对盒式平均；奇数尾列/尾行作为独立像素保留；
  颜色按预乘 alpha 平均，透明区的任意 RGB 不会染到网丝边缘。
- **覆盖率校正版**：以原图在阈值 T 下的通过比例 `r₀` 为参照，每级把 alpha 边界
  平移到恰好 `C = round(r₀·N)` 个通过像素，使导出的 PNG 在引擎里用同一个阈值
  就能保持远景覆盖率。

每一级都显示实际通过比例；当本级像素数小到无法精确表达 `r₀·N` 时，给出
**最接近的通过像素数**与**剩余误差**。

## 运行

无第三方依赖、无构建步骤。

```sh
# 方式一：直接双击 index.html（经典脚本，file:// 可用；内置自检的 PNG 解码也正常）
open index.html

# 方式二：本地服务器（推荐，可载入 samples/ 下的附带样例）
npm run serve        # 或 python3 -m http.server 4189
# 打开 http://127.0.0.1:4189/
```

URL 参数：`index.html?sample=lastcol` 直接载入 9×5 末列样张；`?sample=lastrow` 载入 5×9 尾行样张。

## 验收与样例

```sh
npm test             # node tools/selftest.cjs：尺寸链、9×5 末列、染边、校正性质、PNG/ZIP 闭环
npm run samples      # 重新生成 samples/*.png（细条+圆孔、9×5、5×9）
```

页面打开后会自动运行一组等价的浏览器内自检（含导出 ZIP → 解码 → 清单核对闭环），
结果显示在页面底部「内置验收自检」面板。

### 9×5 验收样张

`samples/last-column-9x5.png` 由 `js/textures.js` 的 `makeLastColumnSample()` 确定性生成：
9×5 中**最后一列**（x=8，5 像素）是唯一 alpha≥128 的区域，参照比例 5/45。

尺寸链与关键计数（T=128）：

| 级别 | 尺寸 | 普通通过数 | 校正通过数（= 最接近整数） |
|---|---|---|---|
| L0 | 9×5 | 5 | 5 |
| L1 | 5×3 | 3（全部在最右列，尾列未丢） | 2 |
| L2 | 3×2 | 2 | 1 |
| L3 | 2×1 | 1 | 0 |
| L4 | 1×1 | 1（127.5 四舍五入为 128） | 0（最近整数为 0，残差 1/9） |

朴素 `floor(w/2)` 对半会把第 9 列整体丢掉（L1 退化为 4×2、通过 0）；
本工具的尾列保留规则正是为此而设。

## 导出物

「导出全部级别 PNG + 清单（ZIP）」生成：

```
plain_L0_9x5.png … plain_L4_1x1.png
corrected_L0_9x5.png … corrected_L4_1x1.png
manifest.json
```

`manifest.json` 记录工具版本、源图尺寸、阈值与阈值规则、参照通过比例、
降采样方法，以及每条链每一级的尺寸、像素数、通过数、实际比例、
参照目标 `r₀·N`、最接近通过数、计数/比例误差和对应 PNG 文件名。
用页面上的「载入导出 ZIP」可把导出物重新解码进同一预览并逐项核对。
统计表每行的 **PNG** 按钮可单独下载该级。

## 目录

```
proof/
  index.html          校样页
  styles.css
  js/
    pipeline.js       纯逻辑：尺寸链、预乘降采样、覆盖率校正、统计、清单（UMD）
    textures.js       确定性内置样张：细条+圆孔 / 9×5 末列 / 5×9 尾行（UMD）
    codec.js          零依赖 PNG 编码 + ZIP(STORE) 打包/读回（UMD）
    viewer.js         WebGL2 双视口 A/B 查看器（连续 LOD / 锁定级别）
    app.js            UI 装配、导入导出、页内自检
  tools/
    selftest.cjs      Node 验收（node:assert + 内置 zlib 解 PNG）
    gen-samples.cjs   生成 samples/*.png
  samples/            生成好的可直接载入的样例 PNG
```

`js/pipeline.js`、`js/textures.js`、`js/codec.js` 同时是浏览器全局脚本和
Node CommonJS 模块，因此浏览器自检与 `npm test` 跑的是同一份算法。

## 操作建议（给美术调远景贴图）

1. 载入原画 PNG，设定与引擎一致的 alpha test 阈值（默认 128）。
2. 看顶部参照比例 r₀ 与两张表：先在「自动镜头」下滚动滚轮拉远，
   观察左右两链在各级的通过比例如何偏离 r₀。
3. 点级别芯片或表格行锁定可疑级别，切「最近邻」+「像素网格」核对 texel，
   或切「通过掩码」直接看阈值二值化结果。
4. 以校正链为目标导出 ZIP/PNG，把 `corrected_L*` 分级贴图（或其清单中的
   阈值/比例）带回引擎验证；也可以只导出单级 PNG 替换测试。
