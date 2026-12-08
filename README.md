# 双列族快照恢复

用Python 3.14运行 `backup.py`，第一个参数为数据目录。`restore BACKUP`安装JSON备份，格式示例为 `{"sequence":10,"customers":{"juna":"east"},"balances":{"juna":15}}`。`put SEQUENCE FAMILY KEY VALUE`写线上WAL，值参数使用JSON。序号由调用方提供，按顺序递增。

`base`读取当前备份快照，`read`读取叠加线上写入后的视图。给恢复加 `--interrupt-between-families`可在两列族处理之间结束进程，退出码为97。数据目录中扩展名为 `.tmp`的文件用于恢复暂存。

每次中断或重开后运行 `python3 measure.py DATA-DIR`，输出当前数据目录直属暂存文件数量和逻辑字节总和。

`read`返回的`sequence`是所选备份的截止位点，叠加更新的线上写入不会更改这个字段。
