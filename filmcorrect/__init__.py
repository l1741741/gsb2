"""filmcorrect —— 灯箱翻拍黑白底片的离线不均匀校正工具。

模块划分：
- pngcodec:  仅依赖标准库 + numpy 的灰度 PNG 读写（支持 8/16 位）。
- flags:     问题像素位掩码与配色。
- manifest:  清单 / 命令行输入解析与分组校验。
- calibration: 暗场/亮场稳健合成、可靠性掩码。
- correct:   暗场扣除 + 亮场除法、问题像素保留/邻域补齐、整组黑白点反相。
- report:    问题图、逐张统计 CSV、运行清单 JSON。
- cli:       命令行入口（``python -m filmcorrect``）。
"""

__version__ = "0.1.0"
