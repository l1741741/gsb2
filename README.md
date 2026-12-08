# 值文件迁移和持有的读视图

使用Python 3.10或更新版本。每次演练选择空临时目录。

```sh
work_dir="$(mktemp -d)"
python3 blobstore.py --root "$work_dir" seed --hot-kib 64 --cold-kib 512
python3 blobstore.py --root "$work_dir" pin earlier
python3 blobstore.py --root "$work_dir" put hot:changed newest --kib 64
python3 blobstore.py --root "$work_dir" pin later
python3 blobstore.py --root "$work_dir" merge --prefix hot: --crash-at published
python3 blobstore.py --root "$work_dir" inspect
python3 blobstore.py --root "$work_dir" release earlier
python3 blobstore.py --root "$work_dir" release later
python3 blobstore.py --root "$work_dir" inspect
```

读端的视图由独立读租约维持，合并子进程退出并不释放租约。故障点为`first-copy`和`published`，退出状态为71，省略参数则正常完成。合并的`bytes`包含中断前已复制的实际值文件字节数。清理只删除当前视图和各读租约都不再引用的值文件，`release`释放一份视图后立即回收仅它引用的值文件。`inspect`会先恢复和清理目录，随后展示当前和各持有视图的SHA-256、未参与迁移的文件身份，以及实际值文件总字节数。加上`--without-cleanup`只查看现有文件和引用。
