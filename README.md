# 账户条件写入

需要Python 3.9以上版本和SQLite。数据在临时SQLite WAL数据库生成。

```sh
python3 workload.py idle
python3 workload.py rotate
python3 workload.py reply
```

`rotate`让同账户的两个请求在日志换段时重叠。`reply`暂停一笔已经落盘的回执，并提交更新的请求。两种并发负载都会向另一账户提交一次写入，并显示暂停期间同账户及另一账户的回执和重开后的历史。

`Register.cas(account, request, expected, balance)`返回是否写入、决定时的版本、余额及日志段。`history(account)`按版本列出提交记录。
