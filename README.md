# 恢复到指定备份版本

用Python 3.14运行 `restore.py`，第一个参数为数据目录。执行 `restore PLAN --through N`恢复到版本N，输出已读取的分片ID。`read`显示当前可见的恢复边界和记录。

备份清单示例为 `{"checkpoint":"base.json","chunks":[{"id":"c12","file":"part.json"}]}`。检查点示例为 `{"through":5,"items":{"a":{"version":3,"value":"west"}}}`。分片是待应用的变更列表，例如 `[{"key":"a","version":6,"value":null}]`。值为 `null`的变更表示删除。同一分片ID表示同一批变更，键和版本相同的备份记录具有相同内容。

给恢复命令加 `--interrupt-after N`，可在完成N个分片时以97退出。扩展名为 `.tmp`的文件属于恢复暂存区。

每次中断或重开后运行 `python3 measure.py DATA-DIR`，输出当前数据目录直属暂存文件数量和逻辑字节总和。
