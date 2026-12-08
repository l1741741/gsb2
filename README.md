# 账户查询索引

用Python 3.14运行 `accounts.py`，第一个参数为数据目录。记录命令为 `record ACCOUNT REGION`，读取命令为 `lookup`，发布最新索引为 `rebuild`。索引查询返回最近发布的账户到区域映射，重复记录的账户以最后一次记录为准。记录成功返回 `ack`。

给 `rebuild` 加 `--interrupt-after N`，命令会在处理完指定数量的账户后以97退出。重建工作区中的临时文件扩展名为 `.tmp`。同一数据目录只支持一个重建进程，其他进程可以继续登记账户。

每次中断或重开后运行 `python3 measure.py DATA-DIR`，输出当前数据目录直属暂存文件数量和逻辑字节总和。

重建可加 `--ready READY --resume RESUME`。生成READY文件后可在另一终端登记账户并查询当前索引，创建RESUME文件后恢复发布。
