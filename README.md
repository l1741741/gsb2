# 带TTL的SST合并

Python 3.10或更新版本即可运行。数据在临时目录里，无外部服务。

```sh
python3 db.py probe --without-merge
python3 db.py probe --cycles 12
```

视图输出把值简写成字符数。合并输出中的`bytes`是实际写出的SST字节数。工作负载推进逻辑时钟，无需等待。

用`python3 db.py replay`可从标准输入传入JSON操作列表并返回完整读值。时钟只向前走，等于过期时间时值已过期。较新版本到期不会恢复被它覆盖的旧版本。

| 操作 | 参数，按位置 |
| --- | --- |
| `clock` | 逻辑时间 |
| `put` | 键、值、过期时间或`null` |
| `flush` | 输出文件标签 |
| `hold`、`release` | 快照名 |
| `read` | 快照名或`null`（当前）、输出标签 |
| `compact` | 输入文件标签列表、输出文件标签、统计标签 |
| `reopen` | 无，需清空待刷写队列并释放所有快照 |
