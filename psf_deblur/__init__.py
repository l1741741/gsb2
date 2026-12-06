"""psf_deblur —— 固定相机方向性拖影的本地正则复原工具包。

模块划分:
  config      配置加载与校验
  imgio       8/16 位灰度 PNG 读写(保留尺寸与位深)
  psf         点扩散核读取、校验、单位能量归一与 FFT 核放置
  conv        带边界延拓(mirror/edge/zero/wrap)的 FFT 卷积
  deconv      Tikhonov 正则化频域复原(多档强度)
  metrics     误差统计、裁剪统计、刻线位置/噪声区域测量
  sheets      对照图、误差图、放大图、边界影响图的 PIL 绘制
  pipeline    按配置跑完整流程并写出报告与产物
  samplegen   不对称拖影合成样例生成
  position_check  核原点偏移的复原位置检查
"""

__version__ = "1.0.0"
