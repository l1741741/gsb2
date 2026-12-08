# 仓库库存预留

启动需要Python 3.9以上版本和SQLite，使用标准库。命令自行创建并清理临时数据库。

```sh
python3 workload.py idle
python3 workload.py contended
python3 workload.py contended --capacity 25
```

`contended`暂停第一笔请求的接收端，随后发起同货品的另一笔预留和一笔其他货品的预留。输出保留回执、落盘顺序、剩余库存、暂停期间同货品与其他货品的确认情况、重开后的重试结果。

`Inventory.reserve(item, request, units)`返回`accepted`与本次决定完成时的`remaining`。同货品、同请求号和数量的重试返回原回执。传入的`intake(item, request)`代表可出现延迟的接收端调用。
