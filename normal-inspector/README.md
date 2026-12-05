# 法线贴图切线空间检查器 (normal-inspector)

离线浏览器小工具：给模型师定位"共用 UV 的镜像网格上，法线贴图凹纹看着像鼓起来"这类问题——顺着渲染结果点到出问题的顶点，看该处的几何法线 / 切线 / 副切线，判断要改贴图还是改切线方向。

无第三方依赖：纯数学核心（OBJ 解析、逐面切线空间、校验、样例生成）可在 Node 里单测；查看器用浏览器内置 WebGL。

## 运行

```sh
npm test           # node --test，23 个用例
npm run gen:assets # 重新生成 assets/ 样例（已提交，非必须）
npm run demo       # python3 -m http.server 4174
```

打开 `http://localhost:4174/demo/`。页面载入样例镜像条带 + 倾斜高低纹贴图。

## 功能对照

1. **导入与光照**：载入本地 OBJ（`v`/`vt`/`vn`/`f`，支持负索引与多边形扇形三角化）和任意 RGB 法线贴图（文件选择或样例）。方位角 / 仰角滑杆转动定向光（视口内黄色箭头）；勾选框切换贴图前后结果。
2. **采样点切线空间**：点击表面拾取，画出 N（蓝）/ T（红）/ B（绿）。切线按 `(位置, UV, 法线, 镜像手性)` 分桶累积——共享空间顶点但 UV 或镜像方向不同的面各自保留正确的切线空间，拾取共享顶点时会列出全部孤岛。
3. **绿通道与接缝**：`翻转绿通道` 在同一光照下切换 OpenGL(Y+) / DirectX(Y−) 两种解释；`对准镜像接缝` 一键放大接缝。正交化后的切线架保证平坦贴图（128,128,255）的结果与直接用顶点法线一致（有单测覆盖）。
4. **坏面定位与报告**：UV 退化（压成线 / 缺 UV）、法线失效（零长度 / 非有限 / 缺失）、索引越界的三角形会被品红高亮并列入右侧面板，点击即把相机对准该面（选中面变黄）；越界面无法成形的顶点画成红点。正常面照常渲染、照常拾取。`导出面级报告 JSON` 含原始面号（`sourceFace`，OBJ 里的 f 行序）与三角索引。
5. **样例资产**（`assets/`，由 `tools/generate-assets.mjs` 生成）：
   - `mirrored-strip.obj`：左右共用同一段 UV 的镜像条带（接缝顶点共享），外加一个面积正常但 UV 压成一条线的面。
   - `defects.obj`：再追加零长度法线面与索引越界面。
   - `ridges-normal.png`：倾斜 30° 的高低纹切线空间法线贴图；`flat-normal.png`：平坦贴图。
   - 区分两类错误：`强制副切线正手性` 复现镜像侧凹变鼓——只有镜像半边变；`翻转绿通道` 两半一起变。单测 `sample distinguishes mirrored-bitangent error from green-channel error` 固化了这个判别逻辑。

## 结构

```
src/obj.js         OBJ 解析（保留越界索引与原始面号供校验）
src/validate.js    面级校验报告
src/tangents.js    逐面切线空间 + 分手性累积的正交切线架
src/normalmap.js   高度场→法线贴图、双线采样式（CPU，与着色器同约定）
src/shading.js     切线空间→世界法线、Lambert
src/sample-mesh.js 样例 OBJ 生成
src/viewer.js      WebGL 查看器（渲染 / 拾取 / 指示线 / 坏面高亮）
tools/png.js       最小 PNG 编码器（node:zlib）
tools/generate-assets.mjs
demo/              浏览器界面
tests/             node --test
```

着色器里的法线重建与 `src/shading.js` 是同一份数学：采样 `(r,g,b)*2-1`，可选翻转 G，`B = cross(N,T)*w`，`n = T*x + B*y + N*z`。
