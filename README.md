# 分段合并的发布和恢复

使用Python 3.10或更新版本。请为下列命令准备新的临时目录，避免混入别的目录状态。

```sh
work_dir="$(mktemp -d)"
python3 install.py --root "$work_dir" seed
python3 install.py --root "$work_dir" inspect
python3 install.py --root "$work_dir" compact --crash-at first-output
python3 install.py --root "$work_dir" inspect
```

`compact`不带故障参数时正常运行。故障位置还可以选择`all-outputs`和`after-publish`。指定故障时，合并进程会在对应位置退出，退出状态为71。每次`inspect`都从磁盘打开并做恢复。输出显示当前目录成员、查询结果的键和值头部、值长与SHA-256，以及实际SST总字节数和剩余的无引用SST。

在另一个全新目录初始化后，用`legacy-interrupt`生成旧版合并停在半发布时的目录；该命令退出状态同为71。接下来运行`inspect`查看恢复结果。
