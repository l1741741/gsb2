# 自生成样例数据集

由 `vsync demo` / `tools/selftest.py` 生成，所有画面均为程序绘制并烧录了
机位、文件 id 与实际解码帧号；A 组 25fps，B 组 29.97fps，窗口跨午夜。
可直接运行：

```sh
python3 -m vsync validate samples/manifest.json
python3 -m vsync find samples/manifest.json --tc 2026-12-01T00:00:00:00
python3 -m vsync grab samples/manifest.json --tc 2026-12-01T00:00:00:00 --outdir samples/frames-midnight
```
