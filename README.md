# gsb2

gsb2 任务工作仓库。

## wavecache — 离线多级波形缓存工具（本任务交付）

声效组的几秒到几分钟 PCM WAV 可滚动波形缓存：分块读取不整段加载、
多级 min/max 金字塔保留短尖峰与尾部残桶、任意区间/倍率查询且跨级不跳区、
源文件改动或缓存半写可识别失效、自带零依赖 Canvas 本地查看器。

```sh
python3 scripts/make_fixtures.py tmp/wvc-demo
python3 -m wavecache.cli build tmp/wvc-demo/pulse_stereo.wav
python3 -m wavecache.cli serve tmp/wvc-demo/pulse_stereo.wav   # 打开 http://127.0.0.1:8765/
python3 scripts/validate.py                                   # 28 项端到端验收
```

详见 [`wavecache/README.md`](wavecache/README.md)。

## renderer — Canvas 2D 场景基线

`renderer/` 是独立的零依赖 Canvas 2D 场景图基线（`cd renderer && npm test`），
与 wavecache 相互独立；wavecache 自带 `viewer/` 波形查看器。
