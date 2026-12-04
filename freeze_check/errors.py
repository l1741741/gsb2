"""自定义异常：单个视频解析失败不应中断整批任务。"""


class FreezeCheckError(Exception):
    """本工具内部错误的基类。"""


class VideoProbeError(FreezeCheckError):
    """ffprobe 无法读取或视频流信息缺失。"""


class VideoDecodeError(FreezeCheckError):
    """ffmpeg 解码画面失败，或解出的帧数与探测结果不一致。"""


class ConfigError(FreezeCheckError):
    """配置文件内容不合法。"""
