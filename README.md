# gsb2

gsb2 任务工作仓库。

## 任务 45202：离线多机位节目时钟查找与分屏代理工具

`video-sync/` 是本任务的交付物：读取本地视频与人工标注的节目时码，
把同一节目时间定位到两个拍摄组各机位的具体文件与真实解码帧，
并生成带时间来源占位、音视频等长的低分辨率分屏代理片；
附带自生成带帧号画面的 19 项像素级自验证。

```sh
cd video-sync
python3 tools/selftest.py     # 完整自验证（需 ffmpeg/ffprobe）
python3 -m unittest discover -s tests
```

详见 [`video-sync/README.md`](video-sync/README.md)。

`renderer/` 为任务初始环境自带的独立 Canvas 2D 场景基线，未改动。
