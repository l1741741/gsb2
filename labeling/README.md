# 3D 标注摆放与遮挡规则预览

无第三方依赖的本地浏览器预览，用于调通三维零件讲解页的标注摆放与遮挡规则。
与仓库根目录的 Canvas 2D 基线保持同样的约定：ES modules、`node:test`、静态 demo、零运行时依赖。

## 快速开始

```sh
# 生成样例场景 JSON（已随仓库提供一份，可随时重新生成）
npm run generate-sample

# 单元测试
npm test

# 本地预览（若 4174 被占用，可换端口：python3 -m http.server <port>）
npm run demo
# 浏览器打开 http://localhost:4174/demo/
```

## 功能与需求对应

| 需求 | 实现位置 |
| --- | --- |
| 读取同坐标系的三角面 / 锚点 / 名称 JSON，可旋转缩放、透视/正交切换 | `demo/main.js`、`src/view.js`、`src/math3d.js` |
| 画面内判定与遮挡判定；贴面锚点不被自身表面误遮，其它零件挡在前面则收起 | `src/visibility.js`、`src/mesh.js`（`excludeSurfaceIds` + 贴面容差 `tMin`） |
| 标签互不重叠、引线起点跟随投影、有限槽位按优先级保留、排不下进侧边清单 | `src/layout.js`、`demo/main.js` |
| 缩放/轻微转动时标签尽量留原侧（迟滞），被挡后可重排，同机位结果可复现 | `src/layout.js` 的 `previous` 机制；纯函数无内部状态 |
| 点击名称高亮锚点；侧边说明出界/遮挡原因；导出当前机位 JSON | `src/report.js`、`demo/main.js` |
| 样例含三个投影相近锚点与一块可旋转到前方的挡板 | `scripts/generate-sample.js` → `demo/sample-scene.json` |

## 模块结构

- `src/math3d.js`：向量/矩阵、球坐标相机、透视与正交投影、屏幕拾取射线。
- `src/mesh.js`：盒体/圆柱三角面构建、刚体旋转、Möller–Trumbore 射线求交（含背面剔除）。
- `src/view.js`：每帧视图状态、挡板运动学、锚点随挡板旋转、批量投影。
- `src/visibility.js`：锚点三分类 `visible / occluded / offscreen`，遮挡者信息与原因。
- `src/layout.js`：左右两列有限槽位布局、优先级排序、对侧兜底、迟滞与重叠校验。
- `src/report.js`：四类最终状态汇总（可见/遮挡/出界/位置不足）与 JSON 导出。
- `src/draw3d.js`：Canvas 2D 画家算法绘制三角面、锚点标记、肘式引线。
- `scripts/generate-sample.js`：程序化样例场景（132 个三角面、9 个锚点）。
- `tests/`：25 个 `node:test` 用例，覆盖数学、网格、可见性、布局与报告。

## 挡板角度约定

绕铰链 `(0, 1.5, 1.2)` 的 +X 轴：

- `0°`：板垂在主机正面之前（**关闭**，三个正面锚点被遮挡）；
- `-90°`：板向上翻到铰链前方水平（**打开**，正面锚点露出）；
- demo 滑块在 `[-90°, 0°]` 连续调整，可观察遮挡状态的切换过程。

## 导出报告结构

```jsonc
{
  "camera": { "mode": "perspective", "yaw": ..., "pitch": ..., "distance": ..., "baffleAngleDeg": ... },
  "viewport": { "width": ..., "height": ... },
  "summary": { "total": 9, "visible": 7, "occluded": 2, "offscreen": 0, "noSpace": 0 },
  "groups": { "visible": [...], "occluded": [...], "offscreen": [...], "noSpace": [...] },
  "anchors": [
    {
      "anchorId": "bolt-center", "name": "定位销", "status": "occluded",
      "reason": "被零件「baffle」的表面遮挡",
      "occluder": { "partId": "baffle", "surfaceId": "...", "distance": 3.21 },
      "screenPosition": { "x": 445.1, "y": 302.5 }, "placement": null
    }
  ]
}
```

## 已知边界

- 画家算法按三角面平均深度排序，极端穿插几何可能有绘制顺序误差，不影响射线遮挡判定的正确性。
- 射线求交的贴面容差固定为 0.02 个世界单位（场景单位为米），若更换尺度差异很大的数据需调整 `raycastTriangle` 的 `tMin`。
- demo 仅使用 Canvas 2D 与原生 ES module，不支持直接打开 `file://`，需经静态服务访问。
