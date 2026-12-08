# 按生产者任期接收写入

用Python 3.14运行 `producer.py`，第一个参数为数据目录。初始任期为1。使用 `submit EPOCH REQUEST KEY VALUE`提交更新，值为JSON。请求编号可在不同任期重复使用。每4条持久记录轮换WAL分卷。

`handoff EPOCH`切换至编号更大的任期。使用 `--interrupt before` 或 `--interrupt after`分别在切换落盘前后以97退出。`status`显示当前任期和键值，`checkpoint`保存恢复检查点。任期不匹配的未见请求以2退出。每个数据目录一次运行一个命令。

每次检查点后运行 `python3 measure.py DATA-DIR`，统计数据目录直属的WAL分卷数。
