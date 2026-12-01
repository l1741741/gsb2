# gsb2

gsb2 任务工作仓库。

## 钟楼机械联动谜题

`renderer/` 内含一个离线可玩的 Canvas 2D 齿轮联动谜题示范：在固定轴上装不同齿数的轮，
转动一根曲柄，让两只表盘在同一步操作中各自到位。纯前端、无依赖、无网络请求。

```sh
cd renderer
npm test
npm run demo
```

打开 `http://localhost:4173/demo/clockwork.html`。详见 `renderer/README.md`。
