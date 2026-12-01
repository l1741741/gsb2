"""时间接触表离线生成器 (contact-sheet generator).

纯 Python 标准库 + 本机 ffmpeg/ffprobe 实现:

- 按编辑给定的输出时间点与分段速度曲线 (停格 / 正放 / 倒放 / 再次经过同一位置)
  把输出时刻映射到源片时间与真实帧边界;
- 用 ffprobe 枚举源片全部帧 (兼容 CFR 与 VFR), 按真实 PTS 区间落帧,
  查不到的时刻一律标记 missing, 绝不回退取相邻帧;
- 单次 ffmpeg select 批量精确抽取目标源帧, 导出单帧 / 接触表 / 映射明细 / 报告;
- 自带 5x7 位图字体与纯 Python PNG 合成, 不依赖 Pillow, 也不依赖 ffmpeg drawtext
  (部分 Homebrew ffmpeg 未编译 libfreetype)。

命令行入口: ``python3 -m contact_sheet --help``。
"""

__version__ = "1.0.0"
SCHEMA = "contact-sheet-plan/v1"
