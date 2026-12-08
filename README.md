# 预约配额与异步释放

使用Python 3.11以上版本和SQLite。负载用临时WAL数据库及可控时钟。

```sh
python3 workload.py idle
python3 workload.py restart
python3 workload.py retention
```

每个队列有一个当前预留，分配受本队列的容量限制。`request_release(queue, lease)`登记释放任务，消费者用`complete(job)`结算。返回值为`released`、`stale`或`missing`。重复结算返回已登记的终态。

`restart`延迟旧消费者手上的释放操作，让同一数据库的新服务实例接管。它在旧租约到期后分配新租约，也向另一队列发出操作，最后恢复旧消费者并运行清理。

`retention`在释放待处理时推进时钟并观察该任务引用的旧租约，随后结算，再观察完成记录保留到期后的清理。
