# Segment Store

Python 3.11+，标准库即可运行。engine.py提供日志回放、原子批写入、快照和不可变有序文件。键为字符串，值为普通JSON值。仓库中的probe.py使用临时目录创建数据，输出本题相关的实际返回值和测量结果。

运行 `python3 probe.py normal`、`python3 probe.py incident` 或 `python3 probe.py control`。每次都有独立的数据目录，部署数据不参与复现。
