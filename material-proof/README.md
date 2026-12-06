# Material Proof（金属拉丝法线离线校样）

一个零依赖、可离线运行的材质校样工具，用于判断金属拉丝法线图在缩小时的高光闪烁，
到底来自**法线细纹折叠**还是**材质本身设得太亮**。页面用 WebGL2 在同一机位、同一光源、
同一基础材质参数下并排比较两条贴图金字塔：

- **普通 RGB 缩图（naive）**：法线在编码后的 RGB 空间直接盒式平均、不重整，粗糙度只做盒式平均。
  缩小时法线向量缩短、方向随机，正是高光闪烁的来源。
- **法线感知层级（aware）**：平均后重整法线，并按 Toksvig 斜率方差法把法线方向的发散量
  计入粗糙度。方向相互抵消的细纹得到更宽的高光，原本平坦的区域保持输入粗糙度。

## 目录结构

```
src/
  mipmath.js      纯数学：层级尺寸、源纹素分块、法线平均、Toksvig 粗糙度合成
  pyramid.js      两条金字塔的完整构建（原图 → 1×1）与边缘参与统计
  pattern.js      内置生成图：纯平坦 / 全幅交错斜面 / 奇数宽测试图
  png-common.js   与运行时无关的 PNG 拼装、CRC、扫描线滤波
  png.js          Node 侧 PNG 编解码（仅绑定内置 zlib）
  encode.js       表面 ↔ PNG 字节、层级导出、清单、重导入
demo/
  index.html      校样页结构
  style.css
  shaders.js      两个样板共用的 GLSL（GGX 高光）
  glutil.js       WebGL2 纹理/采样器封装
  panel.js        单块样板面板
  browser-png.js  浏览器 PNG（createImageBitmap 解码、CompressionStream 编码）
  main.js         应用状态、控件、差异视图、导入导出
  fixtures/       提交的生成 PNG 与 fixtures.json
scripts/
  generate-fixtures.mjs  重新生成 demo/fixtures
tests/            node:test 单元与集成测试（21+ 项）
```

## 运行

需要 Node.js 20+（开发使用 22）。无第三方包、无远程资源。

```sh
npm test          # 全部单元/集成/冒烟测试
npm run fixtures  # 重新生成 demo/fixtures 下的 PNG
npm run demo      # 静态服务器（默认 http://localhost:4174/demo/）
```

直接用浏览器打开 `demo/index.html` 也可工作；若浏览器对 `file://` 模块有限制，
改用 `npm run demo`。

## 需求对照

1. **同尺寸 RGB 法线 + 灰度粗糙度输入**：页面可替换两张本地 PNG，约定 RGB 为局部
   x、y、z；也提供内置的平坦图与密集交错斜面图（见 `src/pattern.js`）。
2. **逐级缩图到 1×1，输出每级法线与材质可读粗糙度**：`buildAwarePyramid` 生成完整层级；
   抵消处粗糙度升高、高光变宽，平坦区粗糙度不变（`tests/pyramid.test.js`、
   `tests/integration.test.js`）。
3. **奇数尺寸与细长图、边缘纹素参与、数据始终有效**：`sourceBlock` 用无重叠无遗漏的
   半开矩形分块，奇数轴的最后一行/列被最后两个块共享而非丢弃；任意层级法线均为单位向量、
   粗糙度在 [0,1]（`tests/mipmath.test.js`、`tests/pyramid.test.js`）。
4. **两样板共享光源/机位/材质，可缩放、可固定层级或自动选层，切换对照坐标对齐**：
   两条金字塔用同一分块函数，层级尺寸逐一对齐；`ProofPanel` 用同一套 uniform
   （`demo/main.js`、`demo/panel.js`）。
5. **导出单级法线/粗糙度 PNG 与含各级尺寸、原图来源的清单，重导入可重现同级校样**：
   `exportLevel` 产出 PNG + `material-proof-level-v1` 清单；`reimportLevel` 在 8 位量化
   容差内复现（`tests/encode.test.js`）。
6. **奇数宽测试图，边缘单列方向独立变化**：默认 33×17，最右一列沿 y 交替倾斜、粗糙度不同，
   且内部纹素 ny 全为 0；导出的粗层级里边缘纹素出现非零 ny，可据数据分辨该列参与了缩图；
   同时提供同尺寸纯平坦图与交错斜面图比较远景高光（`tests/integration.test.js`）。

## 粗糙度模型说明

`combineRoughness`（`src/mipmath.js`）采用 Toksvig (2004) 的等价斜率方差：

```
variance = (1 - q²) / q²          // q 为平均法线长度
roughness = sqrt(roughness_base² + variance)
```

q=1（方向一致）时粗糙度不变；q→0（方向完全抵消）时粗糙度趋向 1，高光相应变宽。
粗糙度在每一级都被夹在 [0,1]，材质始终可直接读取。

## 编码约定

- 法线：`byte = round(255 * (0.5 + 0.5*n))`，平坦 +z 为 (128,128,255)。
- 粗糙度（灰度）：`byte = round(255 * r)`。
- 重导入复现容差：法线 ≤ 1/127，粗糙度 ≤ 0.5/255（8 位量化极限）。

## 验证范围与局限

Node 测试覆盖金字塔数学、分块、Toksvig 合成、PNG 编解码、导出/重导入闭环、浏览器面板的
纹理上传与采样状态（用最小 WebGL 桩件）。浏览器的实际像素渲染需在有 GPU/显示环境的机器上
打开校样页人工确认；当前沙箱内无头 Chrome 因系统级 ProcessSingleton 限制无法启动。
