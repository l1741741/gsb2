# 同名SST、合并重试与恢复

需要Python 3.10或更新版本。每次对照选择新的测试目录。

```sh
work_dir="$(mktemp -d)"
python3 resume.py --root "$work_dir" seed
python3 resume.py --root "$work_dir" arrange --step 0 --interrupt staged
python3 resume.py --root "$work_dir" write latest
python3 resume.py --root "$work_dir" recover
```

`arrange`登记一个待清理旧作业和一个排队重试，并让重试复用同名SST。`staged`时新输出已落盘但还没发布，`published`时已发布。两种中断都使进程以状态71退出。`none`可作为正常完成的对照。前台写入后，`recover`报告活跃合并文件、键值、缺失文件、孤儿文件数和磁盘上的实际SST总字节数。递增`--step`可重复演练。
