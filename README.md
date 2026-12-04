# gsb2

gsb2 任务工作仓库。

## alpha_match —— 彩色/灰度双片离线核对与合成工具（任务 47931）

`alpha_match/` 是一个零第三方 Python 依赖（标准库 + 本机 ffmpeg/ffprobe）的命令行工具：
把彩色短片与同尺寸灰度遮罩短片放到各自的显示时间轴上，按彩色帧播放顺序做
“最近可用遮罩 + 同一遮罩至多一次 + 等距固定取早”的确定性匹配，输出：

- 按彩色帧顺序的 `timeline.csv`（匹配时间、差值、缺失原因）与 `mask_timeline.csv`
  （遮罩早到 / 末尾缺帧 / 遮罩多出整段的分段审计）、`report.json`；
- 逐帧 RGBA PNG（缺失默认停在检查阶段；可选 `--on-missing empty` 输出保留序号的
  全透明空帧，绝不补前一帧）；
- 首处错位附近的三栏棋盘格预览（原画面 / 遮罩 / 合成边界）。

快速验证：

```sh
python3 alpha_match/make_fixtures.py     # 生成覆盖非整帧偏移、帧竞争、末尾提前结束等场景的小素材
python3 alpha_match/test_alpha_match.py  # 17 项规则单元测试
python3 alpha_match/selftest.py          # 69 项端到端断言（自动生成素材并校验像素/记录/报错）
```

完整用法、时间偏移约定、场景命令与报错说明见 [`alpha_match/README.md`](alpha_match/README.md)。
也可在仓库根目录用 `python3 -m alpha_match check|export ...` 调用。

## renderer

`renderer/` 是独立的 Canvas 2D 场景基线（Node.js，见 `renderer/README.md`），
与 alpha_match 工具无依赖关系。
