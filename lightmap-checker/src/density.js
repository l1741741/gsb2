// 密度检查：从岛的规范纹素映射核算每个实例实际达到的「纹素/米」，
// 与目标 texelsPerMeter 比较，超出 config.densityTolerance 即定位为超差图块。
// 整数纹素对齐带来的取整漂移、声明尺寸与轮廓不一致，都会在这里暴露。

export function evaluateInstanceDensity({ instance, module, island, config }) {
  const target = config.texelsPerMeter;
  const tol = config.densityTolerance;

  // 轮廓在规范内容盒中的实际纹素跨度（统一比例映射后的结果）
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const { c } of island.canonicalPoints) {
    minX = Math.min(minX, c[0]);
    minY = Math.min(minY, c[1]);
    maxX = Math.max(maxX, c[0]);
    maxY = Math.max(maxY, c[1]);
  }
  const spanTexX = maxX - minX;
  const spanTexY = maxY - minY;

  // 以声明的实际尺寸（米）为分母，得到两个局部轴向上的实测密度
  const measuredX = spanTexX / module.sizeMeters.width;
  const measuredY = spanTexY / module.sizeMeters.height;
  const measured = island.scaleK; // 统一缩放系数（两轴一致），作为代表密度

  const deviationX = (measuredX - target) / target;
  const deviationY = (measuredY - target) / target;
  const deviation = (measured - target) / target;
  const worst = Math.max(Math.abs(deviationX), Math.abs(deviationY));
  const status = worst <= tol + 1e-12 ? 'pass' : 'fail';

  let cause = null;
  let suggestion = null;
  if (status === 'fail') {
    const roundingDrift =
      config.integerAlign &&
      Math.abs(deviation) > 0 &&
      Math.abs(measured - target) < target * 0.25;
    if (roundingDrift) {
      cause = `整数纹素对齐后内容盒取整，实测约 ${measured.toFixed(1)} 纹素/米，相对目标 ${target} 漂移 ${(deviation * 100).toFixed(1)}%，超过 ±${(tol * 100).toFixed(0)}% 容差`;
      suggestion = '提高该小块的每米纹素数（让尺寸对应的纹素数更大、取整误差占比更小），或对该模块关闭整数对齐；也可按美术规范放宽 densityTolerance';
    } else {
      cause = `实测密度 ${measured.toFixed(1)} 纹素/米（X 轴 ${measuredX.toFixed(1)} / Y 轴 ${measuredY.toFixed(1)}），相对目标 ${target} 偏差 ${(deviation * 100).toFixed(1)}%`;
      suggestion = '核对 sizeMeters 与轮廓坐标单位是否一致、是否被非等比缩放；排样器不会拉伸图块，偏差来自输入尺寸或取整';
    }
  }

  return {
    instanceId: instance.id,
    moduleId: module.id,
    label: instance.label,
    targetTpm: target,
    tolerance: tol,
    measuredTpm: Number(measured.toFixed(2)),
    measuredAxis: {
      x: Number(measuredX.toFixed(2)),
      y: Number(measuredY.toFixed(2)),
    },
    deviation: Number(deviation.toFixed(4)),
    deviationPct: Number((deviation * 100).toFixed(2)),
    worstDeviationPct: Number((worst * 100).toFixed(2)),
    status,
    cause,
    suggestion,
  };
}
