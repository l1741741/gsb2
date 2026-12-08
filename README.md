# 清算账簿

用Python 3.14运行 `ledger.py`，第一个参数为数据目录。`apply TX SCHEMA CHANGESET`将JSON对象中的多个账户一起写入。对象键为账户名，值是变更记录。版本1示例为 `{"amount":-31,"memo":"refund"}`，币种隐含为CNY，`clearing`隐含为 `false`。版本2示例为 `{"amount":15,"currency":"JPY","clearing":false,"memo":"received"}`。金额按各币种最小单位记整数，备注可选。

`get ACCOUNT ...`读取账户，缺失值为 `null`。`--interrupt row-1`或 `--interrupt commit`让写入命令在指定记录写到一半时退出，退出码为97。`python3 probe.py 32 320`用固定大小的存活数据测试两种日志长度，报告重新打开时由 `tracemalloc`记录的峰值字节数。
