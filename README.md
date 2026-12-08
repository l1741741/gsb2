# 库存对账导出

需要Python 3.11以上版本，使用标准库。命令会在临时目录创建SQLite数据库，运行结束后清理数据。

```sh
python3 workload.py idle
python3 workload.py paused
python3 workload.py wal
python3 workload.py memory
```

`paused`在收到第一页后暂停消费，让另一个连接提交4笔库存划拨。可以用`--rows`和`--page-size`调整规模。输出保留报告摘要、实际流出的行数与库存总量、明细中与初始版本数量不同的行数、暂停期间确认的写入数、新开报告的摘要和Python分配峰值。

`Inventory.report(page_size)`返回可关闭的迭代器。首项是含`revision`、`rows`、`units`的摘要，后续每项是一页按库存位置编号升序排列的`(sku, units)`。分页大小由调用者指定。调用`Inventory.transfer(source, destination, amount)`提交划拨，返回已提交的版本号。

`wal`同样停在第一页。4笔划拨后在同一对位置往返划拨，共320笔。每16笔做一次被动检查点并测量WAL文件大小。

`memory`使用相同页大小，对比2000行和50000行导出。造数与落库发生在计量前，输出由消费者逐页处理，内存统计使用`tracemalloc`。
