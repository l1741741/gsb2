/**
 * 门帘物理场景的静态结构定义。
 *
 * 场景是纯数据（可 JSON 序列化），由场景导入器从本地文件读入。
 * 运行期状态（结点位置、速度、断裂台账等）保存在 ClothEngine 中，
 * 与场景定义分离，保证同一份场景可以被反复重建并得到相同结果。
 */

export interface Vec2 {
  x: number;
  y: number;
}

/** 轴对齐矩形障碍（箱子、平台边缘等）。 */
export interface RectObstacle {
  id: string;
  kind: 'rect';
  /** 左上角坐标（y 轴向下为正）。 */
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 圆形障碍（圆桶、滚石等）。 */
export interface CircleObstacle {
  id: string;
  kind: 'circle';
  x: number;
  y: number;
  radius: number;
}

export type Obstacle = RectObstacle | CircleObstacle;

/** 风力时段：在 [start, end) 时间区间内对所有结点施加水平风。 */
export interface WindPeriod {
  /** 开始时刻（秒，含）。 */
  start: number;
  /** 结束时刻（秒，不含）。 */
  end: number;
  /** 基准加速度（像素/秒²），y 分量一般为 0，保留以便斜风。 */
  base: Vec2;
  /** 阵风振幅（像素/秒²），0 表示恒定风。 */
  gustAmplitude: number;
  /** 阵风频率（赫兹）。 */
  gustFrequency: number;
}

/** 挂架关键帧：挂架在 time 时刻应到达 pos，关键帧之间线性插值。 */
export interface HangerKeyframe {
  time: number;
  pos: Vec2;
}

/**
 * 移动挂架。挂架本身按关键帧做确定运动，挂点（pin）默认焊在挂架上；
 * 播放期可以通过输入事件移动挂架，或松开某个挂点。
 */
export interface HangerSpec {
  id: string;
  keyframes: HangerKeyframe[];
}

/**
 * 挂点：把某个帘布结点固定到世界坐标（fixed）或挂架（hanger）。
 * 松开后该结点恢复为普通质点。
 */
export interface PinSpec {
  nodeId: number;
  target:
    | { kind: 'fixed'; pos: Vec2 }
    | { kind: 'hanger'; hangerId: string; offset?: Vec2 };
}

/** 结构连接（距离约束）。restLength 缺省时按初始结点距离生成。 */
export interface LinkSpec {
  id: string;
  a: number;
  b: number;
  restLength?: number;
  /** 断裂拉伸阈值：当前长度 / 静止长度 ≥ stretchLimit 视为过载。 */
  stretchLimit: number;
  /** 过载持续多久（秒）后断裂。 */
  breakAfter: number;
}

/** 求解器可调参数；默认值见 DEFAULT_SOLVER_CONFIG。 */
export interface SolverConfig {
  /** 固定积分步长（秒）。所有帧率最终都对齐到该步长。 */
  fixedDt: number;
  /** 重力加速度（像素/秒²），y 向下为正。 */
  gravity: number;
  /** PBD 约束迭代次数。 */
  iterations: number;
  /** 结点默认半径，用于与障碍保持间隙。 */
  nodeRadius: number;
  /**
   * 单步允许的最大结点位移（像素）。超过即视为输入无法稳定求解
   * （高速挂架拖拽导致的隧道穿透风险），求解器报错而不是继续。
   */
  maxTravelPerStep: number;
  /**
   * 扫掠终点刺入障碍但仍可由投影纠正的最大深度（像素）。
   * 浅于该深度视为正常接触；更深或整段穿出则判定为穿透失败。
   */
  shallowPenetrationLimit: number;
  /** 风随机数种子，保证阵风在任何机器上可复现。 */
  windSeed: number;
}

export interface ClothSpec {
  /** 结点初始坐标，数组下标即结点 id。 */
  nodes: Vec2[];
  /** 每个结点的质量。长度为 1 时对所有结点统一取值。 */
  masses: number[];
  links: LinkSpec[];
  pins: PinSpec[];
  hangers: HangerSpec[];
  wind: WindPeriod[];
  obstacles: Obstacle[];
  solver: SolverConfig;
}

export const DEFAULT_SOLVER_CONFIG: SolverConfig = {
  fixedDt: 1 / 240,
  gravity: 980,
  iterations: 8,
  nodeRadius: 2,
  maxTravelPerStep: 48,
  shallowPenetrationLimit: 8,
  windSeed: 0x43555254,
};
