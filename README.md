# 前缀合并的分段边界

用Python 3.10或更新版本运行。数据只写入探针的临时目录。

```sh
python3 routing.py probe --without-merge
python3 routing.py probe --low 2 --high 6 --pivot 6
python3 routing.py probe --low 2 --high 11 --pivot 6
```

参数依次控制删除区间起点、排除的终点及输出分段点，可用`--prefix`换前缀。探针报告合并前、合并后、重新打开后的完整键值，合并的输出段数，以及邻近区间的SHA-256和原文件变动数。`guard_rewritten`按文件名、inode、修改时间和SHA-256判断原文件有无变化。
