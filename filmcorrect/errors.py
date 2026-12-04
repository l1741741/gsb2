"""filmcorrect 的异常类型。CLI 捕获后以退出码 2 报告配置/输入问题。"""


class FilmCorrectError(Exception):
    """所有可预期错误的基类（消息可直接展示给用户）。"""


class ConfigError(FilmCorrectError):
    """清单或命令行参数不合法。"""


class SizeMismatchError(ConfigError):
    """同一校准组内图像尺寸不一致；按需求必须拒绝，禁止拉伸。"""


class OverlapError(FilmCorrectError):
    """输出路径会覆盖某个输入原件。"""


class CalibrationError(FilmCorrectError):
    """校准数据本身无法用于校正（例如亮场与暗场整体重合）。"""
