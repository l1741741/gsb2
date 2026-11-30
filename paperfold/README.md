# PaperFold Preview — 纸模折叠展开预览

本地浏览器工具：读取平面多边形纸模的 JSON，沿折缝做刚体折叠，
在任意进度下检查面与面是否真的互相穿过，并度量目标接缝的未合拢距离。
零第三方依赖、零网络请求，仅使用 ES Module 与 Canvas 2D。

## 快速开始

```sh
npm test          # node --test，32 个纯函数测试
npm run demo      # python3 -m http.server，然后打开 http://localhost:4174/demo/
```

> 若 4174 端口被占用，可在本目录自行执行 `python3 -m http.server <其它端口>`，
> 再打开 `http://localhost:<端口>/demo/`。演示页通过相对路径读取 `samples/` 与 `src/`。

## 模型 JSON 结构

```jsonc
{
  "name": "可选的模型名",
  "vertices": [{ "id": "v0", "x": 0, "y": 0 }],
  "faces": [{ "id": "A", "vertices": ["v0", "v1", "v6", "v5"] }],
  "creases": [{
    "id": "c1",
    "facePair": ["A", "B"],
    "edges": { "A": ["v1", "v6"], "B": ["v6", "v1"] },
    "direction": "valley",      // valley 谷折 / mountain 山折
    "endAngle": 90              // 结束角，0–360 度
  }],
  "targetSeam": {               // 可选：两条尚未连接的自由边
    "id": "seam-A-D",
    "edges": { "A": ["v0", "v5"], "D": ["v4", "v9"] }
  }
}
```

约定与限制：

- 纸板平铺在 z=0 平面；每个面是逆时针或顺时针均可的**简单多边形**（不允许自交）。
- 共享折缝的两条边必须引用**同一对顶点编号**，且分别是两个面的相邻顶点边。
- 折缝邻接关系必须构成**森林（无环）**；需要表达“最终要对上的自由边”时用 `targetSeam`，
  不要加折缝，否则会被校验拒绝。
- 同一面可经多段串联折缝继承前面的刚体位姿（见方筒样例 A→B→C→D）。

## 五项需求与实现位置

1. **读取本地 JSON（面、共享折缝、方向、结束角，多段继承）**
   `src/model.js` 校验与规范化；`src/kinematics.js` 的 `buildRig/solveState`
   沿折缝森林从根面逐段做 Rodrigues 刚体旋转。
2. **进度前后滑动不漂移**
   `solveState` 是无状态纯函数，每个进度都从平面布局重新求解，
   不保存上一帧；折缝线用父面当前位姿变换到世界系，沿同一折缝的两面始终共享该线段
   （`tests/kinematics.test.js` 含往返与回到 t=0 的测试）。
3. **标记真穿过，区分邻接与仅贴合，选中显示涉及面**
   `src/geometry.js` 把面耳切三角化，用 Möller 三角形相交判定带体积的穿越，
   共面情形用多边形裁剪区分“正面积重叠（crossing）”与“零面积边接触（touch）”；
   折缝两侧直接归 `adjacent`，不参与穿插判定。UI 侧栏可点选关系行并列出涉及的面。
4. **目标接缝距离 + 具体导入错误**
   `src/seam.js` 输出两端点间隙、中点间隙、最大未合拢距离；
   `src/model.js` 对折缝环（`CREASE_GRAPH_CYCLE`）、重复编号
   （`*_DUPLICATE_ID` / `CREASE_DUPLICATE_PAIR`）、无效共享边
   （`CREASE_EDGE_NOT_ON_FACE` / `CREASE_EDGES_MISMATCH` / `CREASE_UNKNOWN_VERTEX`）
   等逐条给出中文原因，导入失败时页面顶部列出全部问题。
5. **内置样例与可重复测试**
   `samples/clean-tube.json`：四片方筒，三段 90° 谷折，t=1 时间隙为 0，全程无穿插；
   `samples/crossing-panels.json`：两片对折 135°，约 t≥0.9 时外片真穿过根片。
   测试覆盖同一进度反复往返（位姿与穿插结论逐位一致）和三段串联折缝的可重复结果。

## 模块划分

| 文件 | 职责 |
| --- | --- |
| `src/math3d.js` | 三维向量、3×3 矩阵、Rodrigues 旋转 |
| `src/model.js` | JSON 校验（收集全部问题）与规范化模型 |
| `src/kinematics.js` | 折缝森林、任意进度的刚体位姿求解 |
| `src/geometry.js` | 耳切三角化、Möller 相交、共面裁剪、接触三分类 |
| `src/seam.js` | 目标接缝间隙度量 |
| `src/view.js` | 轨道相机与正交投影（纯函数） |
| `src/app.js` | 无 DOM 的预览状态机与点选 |
| `demo/` | Canvas 2D 页面、事件绑定与绘制 |
| `samples/` | 正常合拢与穿插两个内置样例 |
| `tests/` | node:test 测试，32 个用例 |

## 操作

- 滑块或播放按钮改变折叠进度，可随时反向拖动。
- 画布拖动旋转视角，滚轮缩放，点击面选择并在侧栏查看其全部面间关系。
- 点击右侧关系行可定位该对接触面；真穿行为红色描边行，面本身也染红。
- 目标接缝用虚线绘制两条自由边，红色细连线标出尚未对上的端点。
