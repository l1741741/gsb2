# 低可用空间下的检查点

用Python 3.14运行 `checkpoint.py`，第一个参数为数据目录。`put KEY VALUE`接收JSON值，成功返回 `ack`。`checkpoint`写检查点，`base`读取已有检查点，`read`读取叠加WAL后的状态。

`checkpoint --available-bytes N`为本次检查点输出设置空间限额，写满后返回 `ENOSPC` 和退出码28。该选项只限制本次临时输出，可在普通磁盘上复现。数据目录里扩展名为 `.tmp`的文件属于检查点暂存区。

每次中断或重开后运行 `python3 measure.py DATA-DIR`，输出当前数据目录直属暂存文件数量和逻辑字节总和。

检查点可加 `--ready READY --resume RESUME`。看到READY文件后在另一终端执行写入，创建RESUME文件后让检查点继续。
