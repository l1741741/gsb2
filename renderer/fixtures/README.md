# 壁厚复核工具内置样例网格

这些文件由 `src/fixtures.js` 程序化生成（`npm run build:fixtures`），
每个夹具都带有已知答案探针，详见 `src/fixtures.js` 与 `tests/thickness.test.js`。

| 文件 | 说明 | 单位 | 三角形数 | 校验 |
| --- | --- | --- | --- | --- |
| `equal-box.json` / `.obj` | 等厚校准盒 | mm | 12 | 闭合一致 |
| `eccentric-shell.json` / `.obj` | 带偏心内腔的壳体 | mm | 24 | 闭合一致 |
| `pocket-block.json` / `.obj` | 挖槽薄层场景 | mm | 92 | 闭合一致 |
| `missing-box.json` / `.obj` | 缺面版本（开放边） | mm | 10 | 4 条开放边（预期） |
| `wedge-prism.json` / `.obj` | 共边/顶点命中对照 | mm | 8 | 闭合一致 |
| `tetra-vertex.json` / `.obj` | 多面共用顶点 | mm | 4 | 闭合一致 |
