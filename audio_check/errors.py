"""工具内部统一抛出的异常，CLI 负责转成友好报错。"""


class CheckerError(Exception):
    """输入数据或交接表不满足校验前提。"""
