# gsb2
gsb2 任务工作仓库

## 任务 47430：WAV cue 标记检查/更新工具

`wavcue_tool/` 是一个纯 Python 标准库实现的本地命令行工具，用于检查和写回
RIFF/WAVE 整数 PCM 中的 cue 采样点、`labl` 名称与 `ltxt` 选段长度；音频
正文与 `bext` 广播扩展、素材编号、未知块逐字节保留，清单按 ID 幂等合并，
失败写入不会覆盖源文件。

快速验证：

```bash
cd wavcue_tool
bash demo.sh        # 生成双声道样例（含奇数块与两个同位置标记）并演示移除其一
python3 -m unittest discover -s tests -v
```

详见 `wavcue_tool/README.md`。根目录 `wavcue.py` 是等价便捷入口，例如：

```bash
python3 wavcue.py inspect wavcue_tool/demo_work/demo_sample.wav --text
```

`renderer/` 是本仓库原有的独立 Canvas 2D 场景基线，与该工具无关。
