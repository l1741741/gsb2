# 分卷账户导入

需要Python 3.14，仅使用标准库。每次运行会从指定目录重新打开存储。

- `python3 cli.py ./data --volume-bytes 256 import transfer-1 rows.json`导入JSON对象。对象的属性名是账户键，属性值是待写入的内容。成功返回 `ack`。
- `python3 cli.py ./data --volume-bytes 256 get left right`查询账户值，返回JSON对象。缺失项为 `null`。
- 导入可加 `--interrupt row-0` 或 `--interrupt close`。中断进程退出码为97。
- `python3 probe.py 32 256`在两个新目录中分别反复更新同一个键，报告重新打开存储时由 `tracemalloc` 记录的峰值字节数与最后一次完整写入是否读回。
