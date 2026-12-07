# gsb2

gsb2 任务工作仓库。

本任务交付物位于 [`renderer/`](./renderer/README.md)：一个零依赖、可离线运行的
**三角网格壁厚测量台**（浏览器工具 + 可 Node 回归的测量内核 + 六个带已知答案的夹具）。

```sh
cd renderer
npm test          # 34 个测试
npm run demo      # 然后打开 http://localhost:4173/tool/
```
