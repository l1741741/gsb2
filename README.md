# gsb2
gsb2 任务工作仓库。

## 任务 45170：演出存档章节转换工具（`chaptertool/`）

面向「节目时钟章节表 + 按成片顺序排列的剪段表 + 本地成片视频」的离线章节转换：
逐段映射、重放各自跳转、异常分类（完全剪失章节 / 无来源过场 / 成片区间争用）、
按真实帧 PTS 落章（VFR、同帧多标题、末帧界线、非零起点、零长防护）、
导出 ffmpeg 章节与落帧差对照表，并可生成经读回核对的只改容器元数据副本。

**完整说明见 [CHAPTER_TOOL.md](CHAPTER_TOOL.md)。**

快速验证（仅需本机 Python 3.9+ 与 ffmpeg/ffprobe，无第三方依赖、不联网）：

```sh
./scripts/run_sample.sh     # 生成可复现短样片并跑通全链路 + 锚点自检
./scripts/run_tests.sh      # 18 个单元/端到端测试
```

手动转换：

```sh
python3 -m chaptertool convert \
  --video examples/sample/final.mp4 \
  --chapters examples/sample/chapters.json \
  --segments examples/sample/segments.json \
  --outdir /tmp/chapter-out \
  --copy /tmp/chapter-out/final.chaptered.mp4 \
  --include-transitions
```

`renderer/` 是仓库初始快照自带的独立 Canvas 2D 场景基线，与本任务工具无关。
