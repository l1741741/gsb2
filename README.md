# gsb2
gsb2 任务工作仓库

## aspect_audit — 离线视频画幅巡检工具（任务 45194）

用 Python 标准库 + 本机 ffmpeg 对比母版与转码交付版在抽检时间窗内的有效画面边界：
旋转/SAR 换算到显示坐标；抗全黑帧、淡入淡出与黑边文字干扰；检出片内画幅切换与
源/交付持续差异；证据不足标待确认；差异输出带双方边界的并排截图。

- 工具说明与用法：[`aspect_audit/README.md`](aspect_audit/README.md)
- 一键验证（15 个单元测试 + 5 组自生成视频端到端断言，共 79 项检查）：

```sh
bash scripts/verify.sh
```

- 时间窗配置示例：[`examples/windows.example.json`](examples/windows.example.json)
- 自验证视频由 [`tools/make_fixtures.py`](tools/make_fixtures.py) 生成到 `build/fixtures/`
  （`build/` 已在 .gitignore，不入库；脚本不读取或修改任何原有素材）。

快速试用已生成的验证素材：

```sh
python3 -m aspect_audit inspect \
  --master build/fixtures/switch/master.mp4 \
  --deliverable build/fixtures/switch/deliver.mp4 \
  --windows build/fixtures/switch/windows.json \
  --out build/reports/switch
```

仓库中的 `renderer/` 是此前的独立 Canvas 2D 场景基线，与本工具无关。
