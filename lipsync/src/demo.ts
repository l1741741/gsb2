import type { BuildOptions, LipSegmentInput, PoseTable, ShotInput } from './types.js';

/**
 * 合成测试轨（单角色），刻意覆盖三类难点：
 * 1. 闭唇重音：M/P 片段本身短于 minClosureMs，且紧邻强开口 A；
 * 2. 连续极短标记：40~50ms 的 E/O/A 连发，过渡宽度必然交叠；
 * 3. 停顿：两段标注之间留空，回退中性表情；
 * 另外各放一条缺标签与一条未知标签片段，验证中性回退与报告标记。
 */
export interface DemoData {
  characterId: string;
  segments: LipSegmentInput[];
  poseTable: PoseTable;
  options: BuildOptions;
  shots: ShotInput[];
  frameRates: number[];
}

export function buildDemoData(): DemoData {
  const poseTable: PoseTable = {
    neutral: 'NEU',
    poses: {
      NEU: { viseme: 'NEU', label: '中性', openness: 0.05, rounded: 0, width: 0.25 },
      A: { viseme: 'A', label: '强开口', openness: 1, rounded: 0, width: 0.7 },
      O: { viseme: 'O', label: '圆唇', openness: 0.55, rounded: 1, width: 0.2 },
      E: { viseme: 'E', label: '展唇', openness: 0.35, rounded: 0, width: 0.85 },
      F: { viseme: 'F', label: '唇齿', openness: 0.12, rounded: 0.3, width: 0.5 },
      M: { viseme: 'M', label: '闭嘴鼻音(闭唇)', openness: 0, rounded: 0.4, width: 0.3, closed: true },
      P: { viseme: 'P', label: '爆破(闭唇)', openness: 0, rounded: 0.4, width: 0.3, closed: true },
    },
  };

  const segments: LipSegmentInput[] = [
    { id: 's01', viseme: 'A', startMs: 0, endMs: 180 },
    { id: 's02', viseme: 'E', startMs: 180, endMs: 340 },
    { id: 's03', viseme: 'O', startMs: 340, endMs: 520 },
    // 停顿 520–680：无标注段，应回退 NEU
    { id: 's04', viseme: 'M', startMs: 680, endMs: 760, accent: true },
    { id: 's05', viseme: 'P', startMs: 800, endMs: 880, accent: true },
    // 强开口紧贴闭唇重音：A 的淡入包络会伸进 P 的合唇窗，窗内必须仍是 P=1
    { id: 's06', viseme: 'A', startMs: 900, endMs: 1060 },
    // 连续极短标记（40~50ms），80ms 过渡下全程交叠
    { id: 's07', viseme: 'E', startMs: 1060, endMs: 1110 },
    { id: 's08', viseme: 'O', startMs: 1110, endMs: 1155 },
    { id: 's09', viseme: 'A', startMs: 1155, endMs: 1200 },
    { id: 's10', viseme: 'E', startMs: 1200, endMs: 1240 },
    // 停顿 1240–1420
    { id: 's11', viseme: 'M', startMs: 1420, endMs: 1500, accent: true },
    { id: 's12', viseme: 'A', startMs: 1520, endMs: 1680 },
    { id: 's13', viseme: 'O', startMs: 1680, endMs: 1860 },
    // 缺标签：应回退中性并在报告标出
    { id: 's14', viseme: null, startMs: 1860, endMs: 1960 },
    // 未知标签 X：同样回退中性并在报告标出
    { id: 's15', viseme: 'X', startMs: 1960, endMs: 2060 },
    { id: 's16', viseme: 'A', startMs: 2060, endMs: 2240 },
    { id: 's17', viseme: 'M', startMs: 2240, endMs: 2320, accent: true },
    { id: 's18', viseme: 'E', startMs: 2320, endMs: 2480 },
    { id: 's19', viseme: 'O', startMs: 2480, endMs: 2700 },
  ];

  const shots: ShotInput[] = [
    // 切点从重音 s11（M: 1420–1500，合唇窗 1400–1520）内部穿过：
    // 片段开头位于 1450，头部姿势必须是闭唇锁 M=1，而不是张着嘴进入镜头。
    { id: 'shot-cut-through-accent', sourceStartMs: 1450, sourceEndMs: 1900, newStartMs: 0 },
    // 含停顿尾部、两个闭唇重音和极短连发开头，并把本地起点重设到 500ms。
    { id: 'shot-rebased', sourceStartMs: 600, sourceEndMs: 1100, newStartMs: 500 },
    // 一直取到源轨末尾，末尾姿势必须带在片段上。
    { id: 'shot-to-tail', sourceStartMs: 2200, sourceEndMs: 2700, newStartMs: 0 },
  ];

  return {
    characterId: 'hero',
    segments,
    poseTable,
    options: { transitionMs: 80, minClosureMs: 120 },
    shots,
    frameRates: [24, 60],
  };
}
