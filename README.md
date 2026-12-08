# 热点键合并

用Python 3.10或更新版本运行。探针对临时目录生成多个有序SST，结束后清理。

```sh
python3 merge.py probe --versions 2048 --without-merge
python3 merge.py probe --versions 2048 --runs 5 --value-bytes 128 --pins 2,781,1117
python3 merge.py probe --versions 32768 --runs 5 --value-bytes 128 --pins 2,10925,16389
```

`--pins`填写逗号分隔的读序号，`0`表示第一次写入前。输出中的`before`和`after`按快照参数的顺序返回，最后一项为当前值。两个哨兵键与热点键一起合并，另一个哨兵键在未选中的SST。最后释放所有快照再合并，`rows_after_release`只计本轮输出，`reopen`从磁盘重读。
`peak_bytes`取Python分配追踪到的合并窗口峰值，扣除窗口开始时已有分配。窗口包括读入、合并和输出，不计数据生成及合并前后读视图。
