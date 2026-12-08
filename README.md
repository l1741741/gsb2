# 局部SST合并

需要Python 3.10或更新版本，无外部依赖。在临时目录运行以下两个入口，结束后会清理数据。

```sh
python3 run.py probe --without-merge
python3 run.py probe --cycles 12 --cold-kib 512
```

输出包括各视图的键、合并产出的SST字节数，以及合并前后文件内容、inode和修改时间都相同的未选SST标签。`selected_bytes`表示本轮合并后产出的SST总字节数，前台flush不计入合并写入。

`python3 run.py replay`从标准输入读取JSON操作列表，执行下列操作。给`compact`或`read`附上`tag`便于定位输出。

| `op` | 其他字段 |
| --- | --- |
| `put` | `key`、`value` |
| `delete` | `lo`（包含）、`hi`（排除） |
| `flush` | 结果SST的`name` |
| `snapshot`、`release` | 快照的`name` |
| `compact` | 输入文件标签列表`runs`、结果的`name` |
| `read` | 可选`snapshot`、`only`或`ignore`键列表，省略快照时读当前视图 |
| `reopen` | 无附加字段。先flush并释放快照 |
