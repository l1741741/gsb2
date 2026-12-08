# 争用同一输入的合并作业

使用Python 3.10或更新版本。命令用临时目录存放SST，无外部依赖。

```sh
python3 jobs.py probe --without-contender
python3 jobs.py probe --writes 7
```

第二条在作业B写好候选输出时暂停。作业A也用到同一个输入，先推进发布。前台刷盘在B恢复前启动。输出会列出两项作业结果、原来打开的读句柄在两次发布前后的值，以及当前和重开后的值。

`writes_while_paused`只数B恢复前已返回的前台刷盘。为避免阻塞故障挂住探针，前台刷盘等待窗口为1.5秒，到点即恢复B。旧读句柄释放前后的磁盘保留量分别由`pinned_retired_before_release`和`orphans_after_release`给出。
