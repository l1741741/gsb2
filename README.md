# 分区追加队列

用Python 3.9以上版本运行，SQLite数据库由命令在临时目录创建。

```sh
python3 workload.py idle
python3 workload.py pressure
```

`pressure`停住一个分区的首笔刷盘，在同分区追加数据并取消一项，另外给不同分区发送一条记录。输出包括终态回执、队列深度、暂停期间确认、是否已经返回背压结果，以及重开后可读取的日志明细。

`Publisher.submit(partition, request, payload)`返回可查询终态的Future。`history(partition)`返回序号、请求号和原始数据。`pending(partition)`只统计等待刷盘且未取消的请求。
