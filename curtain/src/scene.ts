import {
  DEFAULT_SOLVER_CONFIG,
  type ClothSpec,
  type HangerSpec,
  type LinkSpec,
  type Obstacle,
  type PinSpec,
  type SolverConfig,
  type Vec2,
  type WindPeriod,
} from './types.ts';
import { distance } from './math.ts';

export interface ShortCurtainOptions {
  /** 横向结点数（含两端挂点）。 */
  columns: number;
  /** 纵向结点数（含顶部挂点行）。 */
  rows: number;
  /** 相邻结点水平间距。 */
  spacingX: number;
  /** 相邻结点垂直间距。 */
  spacingY: number;
  /** 左上角世界坐标。 */
  origin: Vec2;
  /** 顶部两个挂点所在挂架的 id。 */
  hangerId: string;
  /** 每个结点的统一质量。 */
  mass?: number;
  /** 拉伸断裂阈值，默认 1.35（即拉长到 135%）。 */
  stretchLimit?: number;
  /** 过载持续秒数后断裂。 */
  breakAfter?: number;
  obstacles?: Obstacle[];
  wind?: WindPeriod[];
  solver?: Partial<SolverConfig>;
}

function linkId(column: number, row: number, orientation: 'h' | 'v'): string {
  return `L-${orientation}-${column}-${row}`;
}

/**
 * 生成一张规则网格短帘：横向结构连接 + 纵向连接，
 * 顶部两端的结点挂在同一个移动挂架上，其余结点为自由质点。
 * 该生成器是纯函数，测试与回放都能用同一组参数逐字节重建场景。
 */
export function buildShortCurtain(options: ShortCurtainOptions): ClothSpec {
  const {
    columns,
    rows,
    spacingX,
    spacingY,
    origin,
    hangerId,
    mass = 1,
    stretchLimit = 1.35,
    breakAfter = 0.5,
    obstacles = [],
    wind = [],
    solver = {},
  } = options;
  if (columns < 2 || rows < 2) throw new RangeError('短帘至少需要 2 列 2 行');
  if (spacingX <= 0 || spacingY <= 0) throw new RangeError('结点间距必须为正数');

  const nodeId = (column: number, row: number): number => row * columns + column;
  const nodes: Vec2[] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      nodes.push({ x: origin.x + column * spacingX, y: origin.y + row * spacingY });
    }
  }

  const links: LinkSpec[] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      if (column + 1 < columns) {
        links.push({
          id: linkId(column, row, 'h'),
          a: nodeId(column, row),
          b: nodeId(column + 1, row),
          stretchLimit,
          breakAfter,
        });
      }
      if (row + 1 < rows) {
        links.push({
          id: linkId(column, row, 'v'),
          a: nodeId(column, row),
          b: nodeId(column, row + 1),
          stretchLimit,
          breakAfter,
        });
      }
    }
  }

  const pins: PinSpec[] = [
    { nodeId: nodeId(0, 0), target: { kind: 'hanger', hangerId, offset: { x: 0, y: 0 } } },
    {
      nodeId: nodeId(columns - 1, 0),
      target: { kind: 'hanger', hangerId, offset: { x: (columns - 1) * spacingX, y: 0 } },
    },
  ];

  const hanger: HangerSpec = {
    id: hangerId,
    keyframes: [{ time: 0, pos: { x: origin.x, y: origin.y } }],
  };

  const spec: ClothSpec = {
    nodes,
    masses: nodes.map(() => mass),
    links,
    pins,
    hangers: [hanger],
    wind,
    obstacles,
    solver: { ...DEFAULT_SOLVER_CONFIG, ...solver },
  };
  return withRestLengths(spec);
}

/**
 * 生成一条两挂点链式短帘：node0 与末端 nodeN 分别固定在两个挂架上，
 * 中间为自由质点，相邻结点各一条连接。
 *
 * 与网格帘不同，链条没有折叠卸力路径：两个挂架拉开距离时，
 * 每一段连接都必须承担拉伸，因此适合精确复现断裂持续时间边界。
 * 纯函数、无环境依赖，可由测试用同一组参数完全重建。
 */
export interface BreakChainOptions {
  /** 连接段数（结点数 = segments + 1）。 */
  segments: number;
  /** 每段静止长度。 */
  linkLength: number;
  /** 链的起点（左挂点）世界坐标。 */
  origin: Vec2;
  leftHangerId: string;
  rightHangerId: string;
  mass?: number;
  stretchLimit: number;
  breakAfter: number;
  obstacles?: Obstacle[];
  solver?: Partial<SolverConfig>;
}

export function buildBreakChain(options: BreakChainOptions): ClothSpec {
  const {
    segments,
    linkLength,
    origin,
    leftHangerId,
    rightHangerId,
    mass = 1,
    stretchLimit,
    breakAfter,
    obstacles = [],
    solver = {},
  } = options;
  if (segments < 1) throw new RangeError('链条至少需要 1 段');
  if (linkLength <= 0) throw new RangeError('链节长度必须为正数');

  const nodes: Vec2[] = Array.from({ length: segments + 1 }, (_, index) => ({
    x: origin.x + index * linkLength,
    y: origin.y,
  }));
  const links: LinkSpec[] = Array.from({ length: segments }, (_, index) => ({
    id: `chain-${index}`,
    a: index,
    b: index + 1,
    stretchLimit,
    breakAfter,
  }));
  const pins: PinSpec[] = [
    { nodeId: 0, target: { kind: 'hanger', hangerId: leftHangerId } },
    { nodeId: segments, target: { kind: 'hanger', hangerId: rightHangerId } },
  ];
  const hangers: HangerSpec[] = [
    { id: leftHangerId, keyframes: [{ time: 0, pos: { ...origin } }] },
    {
      id: rightHangerId,
      keyframes: [{ time: 0, pos: { x: origin.x + segments * linkLength, y: origin.y } }],
    },
  ];

  const spec: ClothSpec = {
    nodes,
    masses: nodes.map(() => mass),
    links,
    pins,
    hangers,
    wind: [],
    obstacles,
    solver: { ...DEFAULT_SOLVER_CONFIG, ...solver },
  };
  return withRestLengths(spec);
}

/** 为缺省 restLength 的连接按初始结点距离补齐，并做结构校验。 */
export function withRestLengths(spec: ClothSpec): ClothSpec {
  const nodeCount = spec.nodes.length;
  const links = spec.links.map((link) => {
    if (link.a < 0 || link.b < 0 || link.a >= nodeCount || link.b >= nodeCount) {
      throw new RangeError(`连接 ${link.id} 引用了不存在的结点`);
    }
    if (link.a === link.b) throw new RangeError(`连接 ${link.id} 的两个端点不能相同`);
    const restLength = link.restLength ?? distance(spec.nodes[link.a]!, spec.nodes[link.b]!);
    if (!(restLength > 0)) throw new RangeError(`连接 ${link.id} 的静止长度必须为正数`);
    return { ...link, restLength };
  });
  return { ...spec, links };
}

function assertFinite(value: number, name: string): void {
  if (!Number.isFinite(value)) throw new TypeError(`场景字段 ${name} 必须是有限数`);
}

/**
 * 从本地 JSON 数据导入场景。只做结构校验与默认值填充，
 * 不访问网络、不接受可执行代码，保证导入路径本身是确定性的。
 */
export function loadScene(data: unknown): ClothSpec {
  if (typeof data !== 'object' || data === null) throw new TypeError('场景必须是 JSON 对象');
  const raw = data as Record<string, unknown>;
  const requiredArrays = ['nodes', 'masses', 'links', 'pins', 'hangers', 'wind', 'obstacles'];
  for (const key of requiredArrays) {
    if (!Array.isArray(raw[key])) throw new TypeError(`场景字段 ${key} 必须是数组`);
  }

  const nodes = (raw.nodes as Vec2[]).map((point, index) => {
    assertFinite(point.x, `nodes[${index}].x`);
    assertFinite(point.y, `nodes[${index}].y`);
    return { x: point.x, y: point.y };
  });
  const masses = raw.masses as number[];
  if (masses.length !== 1 && masses.length !== nodes.length) {
    throw new RangeError('masses 长度必须为 1（统一质量）或与结点数相同');
  }
  masses.forEach((value, index) => {
    assertFinite(value, `masses[${index}]`);
    if (value <= 0) throw new RangeError('质量必须为正数');
  });

  const spec: ClothSpec = {
    nodes,
    masses: masses.length === 1 ? nodes.map(() => masses[0]!) : [...masses],
    links: raw.links as LinkSpec[],
    pins: raw.pins as PinSpec[],
    hangers: raw.hangers as HangerSpec[],
    wind: raw.wind as WindPeriod[],
    obstacles: raw.obstacles as Obstacle[],
    solver: { ...DEFAULT_SOLVER_CONFIG, ...((raw.solver as Partial<SolverConfig>) ?? {}) },
  };

  for (const hanger of spec.hangers) {
    if (hanger.keyframes.length === 0) throw new RangeError(`挂架 ${hanger.id} 至少需要一个关键帧`);
    const times = hanger.keyframes.map((frame) => frame.time);
    if (times.some((time, index) => index > 0 && time <= times[index - 1]!)) {
      throw new RangeError(`挂架 ${hanger.id} 的关键帧时刻必须严格递增`);
    }
  }
  for (const pin of spec.pins) {
    if (pin.target.kind === 'hanger' && !spec.hangers.some((hanger) => hanger.id === pin.target.hangerId)) {
      throw new RangeError(`挂点引用了不存在的挂架 ${pin.target.hangerId}`);
    }
  }
  return withRestLengths(spec);
}
