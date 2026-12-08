# 合并发布与并发刷盘

Python 3.10或更新版本，无外部依赖。命令会在临时目录构造SST和目录版本。

```sh
python3 catalog.py probe --without-race
python3 catalog.py probe --writes 6 --cold-kib 512
```

第二条命令在目标区间的合并输出完成后暂停发布，让前台在其他新文件刷盘。`--stem`可换目标键。输出包括发布后、重新打开后、再刷盘及第二次打开后的完整键值。冷区间大值单独报告SHA-256。`writes_completed_before_release`是暂停期间成功刷盘数，`compaction_bytes`含本轮所有写出的合并SST字节，前台刷盘另计。`unrelated_unchanged`比较冷SST的inode、修改时间和SHA-256。
