# 完成事件发件箱

用Python 3.14运行 `outbox.py`，第一个参数为数据目录。用 `enqueue EVENT ACCOUNT CREDIT`写入事件，事件编号从1开始严格递增，返回 `ack` 表示入队确认。可加 `--body-bytes N`附带指定字节数的事件正文。

`consume --limit N`最多处理N条，返回本次处理的条数。`--interrupt-in-completion`让处理进程在一次完成操作期间立即以97退出。`results`列出已落盘的应用结果，每条含事件编号、账户和计入的数值。`wal-bytes`报告发件箱日志的逻辑字节数。

同一数据目录只运行一个进程。
