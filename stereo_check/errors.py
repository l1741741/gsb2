"""错误类型与退出码。

两类失败必须可区分:
* LayoutError  —— 视频本身的布局/解码问题(不是立体并排、尺寸非法、无视频流等)
* MeasurementError —— 布局没问题, 但画面测不出对应点(无纹理、全遮挡等)
"""


class StereoCheckError(Exception):
    """本工具所有自定义错误的基类。"""


class LayoutError(StereoCheckError):
    """视频布局/解码层面的失败。"""


class MeasurementError(StereoCheckError):
    """布局正常但画面无法得到可靠测量结果。"""


# 退出码约定(写入 README, 供剪辑流水线判断):
EXIT_OK = 0
EXIT_USAGE = 1          # 参数/文件用法错误
EXIT_LAYOUT = 2         # 视频布局失败
EXIT_MEASUREMENT = 3    # 画面测不出来
EXIT_LOW_CONFIDENCE = 4  # 能跑但结果置信度不足(待人工确认)
EXIT_RUNTIME = 5        # ffmpeg 缺失等运行环境问题
