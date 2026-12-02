// 把逻辑网格坐标换算为画布像素的纯函数，渲染层与引擎状态解耦。
export function makeLayout(graph, options = {}) {
  const cell = options.cell ?? 96;
  const padding = options.padding ?? 64;
  const positions = new Map();
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of graph.nodes.values()) {
    minX = Math.min(minX, node.x);
    minY = Math.min(minY, node.y);
    maxX = Math.max(maxX, node.x);
    maxY = Math.max(maxY, node.y);
  }
  for (const node of graph.nodes.values()) {
    positions.set(node.id, {
      x: padding + (node.x - minX) * cell,
      y: padding + (node.y - minY) * cell,
    });
  }
  return {
    cell,
    padding,
    positions,
    width: padding * 2 + (maxX - minX) * cell,
    height: padding * 2 + (maxY - minY) * cell,
  };
}
