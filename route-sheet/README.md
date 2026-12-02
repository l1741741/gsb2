# 矢量路线样张生成器（Route Sheet）

一个零依赖的本地工具，用于在**白天/夜间背景**与多种**色觉模拟**下，对照检查街区路线
在共享路段、点交叉和缩小时是否仍可区分。核心原则：**既定颜色（尤其是受保护颜色）绝不
被自动修改**；区分度通过允许清单内的线形与标记冗余通道恢复，无法满足的交叉点保留为问题。

## 能力对照需求

| 需求 | 实现 |
| --- | --- |
| 1. 读取路线几何、既定颜色、允许的线形/标记组合，显示重叠 | `src/project.js` 校验加载；`src/geometry.js` 网络分析；SVG 面板以描边+外壳绘制重叠 |
| 2. 区分真正共享路段与单点相交 | 共线重叠合并为「共享走廊」并铺成平行车道；单点相交保留同一顶点并画空心环；二者在冲突清单中分别标注 `corridor` / `point` |
| 3. 切换背景与视觉模拟时对照同一几何、线形与图例 | 同一 `plan` 渲染 `day/night × normal/protanopia/deuteranopia/tritanopia/achromatopsia` 面板，几何与样式分配完全一致 |
| 4. 导出 SVG 与冲突清单；不自动改受保护颜色 | `src/cli.js build` 输出 `sheet.svg`、`zoom.svg`、单面板、`conflicts.json`、`conflicts.md`；颜色字段只读，无解问题保持 `open` |
| 5. 本地样例：共享后分流、极相近线、缩放辨识 | `examples/` 四个 JSON，含受保护颜色无解场景 |

## 目录

```
route-sheet/
├── src/
│   ├── color.js       # sRGB、CIE Lab、CIEDE2000、WCAG 对比度
│   ├── vision.js      # Machado(2009) 色觉缺陷矩阵 + 全色盲
│   ├── geometry.js    # 线段相交、共线重叠、走廊车道偏移、相近线距离
│   ├── styles.js      # 线形/标记注册表、允许组合校验、回溯求解器
│   ├── project.js     # 项目 JSON 加载与校验
│   ├── conflicts.js   # 冲突评估与求解编排
│   ├── svg.js         # 单面板 / 全对照 / 缩放条 SVG 渲染
│   ├── report.js      # JSON 与 Markdown 冲突清单
│   └── cli.js         # 命令行入口
├── examples/          # 四个本地样例
├── tests/             # node:test 单元测试
└── demo/              # 浏览器交互演示（静态文件，无构建）
```

## 使用

需要 Node.js ≥ 20，无需安装依赖。

```sh
# 校验与分析（不写文件，有未解决问题时退出码为 2）
node src/cli.js validate examples/shared-split.json

# 导出全部 SVG 与冲突清单到 dist/
npm run build:examples
# 或指定项目与输出目录
node src/cli.js build examples/*.json --output dist

# 单元测试
npm test

# 浏览器演示（从 route-sheet 目录启动，以便访问 src/ 与 examples/）
npm run demo
# 打开 http://localhost:4174/demo/
```

## 项目 JSON 结构

```jsonc
{
  "name": "sample-shared-split",
  "thresholds": { "deltaE": 8, "contrast": 3 },     // 色差与对比度阈值
  "tolerances": { "sharedPoint": 0.75, "nearGap": 6, "minScreenGap": 3, "laneSpacing": 8 },
  "allowedDashes": ["solid", "dashed", "dotted", "dashDot", "longDash"],
  "allowedMarkers": ["none", "circle", "square", "triangle", "diamond", "star"],
  "themes": {
    "day":   { "background": "#f4f1e8", "labelColor": "#3a3830", "...": "..." },
    "night": { "background": "#101722", "labelColor": "#d7e0ea", "...": "..." }
  },
  "routes": [
    {
      "id": "R1",
      "label": "1 号线",
      "color": "#2563eb",      // 既定颜色，全程只读
      "protected": true,       // 仅保护颜色；线形仍可在允许清单内调整
      "styleLocked": false,    // 显式锁定线形时求解器不得改动
      "style": { "dash": "solid", "marker": "circle" },
      "points": [{ "x": 40, "y": 160 }, { "x": 320, "y": 160 }]
    }
  ],
  "testZooms": [{ "label": "缩览 35%", "scale": 0.35 }]
}
```

## 冲突类型与处理策略

- `color-collapse`（警告）：某色觉模式下两线 ΔE000 低于阈值。仅记录，因为颜色不可改；
  靠后续线形/标记通道补偿。
- `low-contrast`（错误）：路线颜色与面板背景的 WCAG 对比度不足。受保护颜色保留为人工问题。
- `style-conflict`（错误）：共享/交叉/相近的两线线形与标记完全相同。求解器在允许组合内
  回溯寻找可行分配；找到则标记 `resolved` 并给出建议，找不到（组合不足或样式锁定）则保持
  `open`。
- `zoom-merge`（警告）：在声明的最小缩放下，车道或相近线的屏幕间距低于 `minScreenGap`。

## 设计要点

- **共享 ≠ 相交**：共线且重叠非零长度才进入走廊，按车道数向两侧等距偏移，沿线全程可辨认
  归属；单点相交不偏移，仅在顶点画空心环。
- **冗余编码**：共享走廊强制要求不同线形（标记可能被车道遮挡）；点交叉与相近并行接受
  「不同线形」或「两种不同的非空标记」。
- **同一数据多重呈现**：所有面板、缩放条、清单都由一次 `buildPlan` 的结果生成，数字与图形
  不会不一致。
- **可追溯**：每条 SVG 路线带 `data-route`，每个面板带 `data-theme`/`data-mode`，问题徽标带
  `data-issue`，与清单中的 `ISSUE-xxx` 编号对应。

## 验证边界

单元测试覆盖颜色科学、色觉矩阵、几何边界（近共线伪交点、端点近接、共线重叠、三车道走廊）、
求解器可行/无解分支与 SVG 结构。测试不替代人眼判断：最终请用浏览器演示在各面板间实际比对。
