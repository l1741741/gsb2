# gsb2

gsb2 任务工作仓库。

## 任务 48971：离线压齿音工具 `deess/`

针对讲解录音齿声刺耳、整轨削高频会闷元音的问题，提供纯 Python 标准库的
离线压齿音工具：相邻频带相对变化检测、持续底声/宽带瞬态区分、候选合并与
启动释放包络、最大衰减封顶告警、只压目标高频带并保留低频、全长 WAV 与
选段“原声/处理后/差值”三元组导出、中文报告、Canvas 圈选试听页、可重建
合成录音与逐项核对。

```sh
./demo.sh                                   # 一键端到端演示（产物在 deess_demo/）
python3 -m unittest discover -s tests -v   # 12 项测试
python3 -m deess --help                     # 命令与全部参数
```

详见 [`deess/README.md`](deess/README.md)。

## `renderer/`

与本任务无关的独立 Canvas 2D 场景基线（Node 测试 + 静态演示），保持原样。
