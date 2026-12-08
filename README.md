# 银行日终核对

用Python 3.9以上版本运行，使用标准库和临时SQLite WAL数据库。

```sh
python3 workload.py idle
python3 workload.py rebuild
python3 workload.py switch
```

`rebuild`在重建尚未发布时发出查询、删除一条账户记录、修改另一条余额并新增账户。`switch`让一份日终报告跨过索引切换。输出包含开始时报告、与切换交错的报告（如有）、暂停期间确认的账户变更数和最后的报告。

`ClosingBook.report()`返回索引代次、按编号排序的账户、以余额和账户编号排序的索引记录以及余额汇总。
