# 增量缓存刷新

需要Python 3.9以上版本和SQLite。数据在临时目录生成。

```sh
python3 workload.py idle
python3 workload.py overlap
python3 workload.py overlap --rounds 12
```

`overlap`暂停正在接收数据的刷新任务。期间分别进行新查询和上游提交，随后恢复刷新，比较已打开的视图和新视图。在旧读者退出前继续发布若干次，输出每次发布后`stats()`报告的已退役视图数。
