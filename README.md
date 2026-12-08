# 分页报告租约

使用Python 3.11以上版本和SQLite。报告和租约在临时目录生成。

```sh
python3 workload.py idle
python3 workload.py shared
python3 workload.py separate --rounds 12
```

`shared`让两个令牌指向同一代报告，`separate`让它们指向不同代。两个负载都在读者手持前一页时发布新报告，再取消其中一个令牌、续期另一个，并读取剩余页。使用可控时钟推进租约期限。输出包括续期后的代次、依然保留的代次和到期后的清理结果。

`open(ttl)`返回续页令牌，`page(token, after, limit)`使用上页最后一个键作为游标。取消或过期令牌不能继续读取。所有租约时长使用秒。
