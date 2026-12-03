"""animframe 自有错误类型。所有可预期的输入/输出问题都抛 :class:`AnimError`。"""


class AnimError(Exception):
    """GIF/APNG 解析、合成、排期或导出阶段的可预期错误。"""
