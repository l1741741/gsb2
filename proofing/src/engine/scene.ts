// 场景文件解析：JSON -> LoadedScene（世界空间三角网格 + 解析后的材质/相机/背景）。
import {
  composeInstanceMatrix,
  transformPoint,
  v3,
} from './math.js';
import type {
  BackgroundDef,
  CameraState,
  InstanceDef,
  LoadedScene,
  MaterialDef,
  MeshDef,
  RGB,
  SceneFile,
  Vec3,
  WorldTriangle,
} from './types.js';

export class SceneParseError extends Error {}

export const DEFAULT_CAMERA: CameraState = {
  mode: 'perspective',
  target: [0, 0.72, 0],
  yawDeg: 18,
  pitchDeg: 7,
  distance: 3.6,
  fovDeg: 42,
  orthoHeight: 2.4,
  near: 0.01,
  far: 100,
};

export const DEFAULT_BACKGROUND: BackgroundDef = {
  kind: 'solid',
  rgb: [233, 236, 241],
};

/** 解析颜色：[r,g,b]（0..255 或全分量 <=1 时按 0..1 解释）或 #rgb / #rrggbb。 */
export function parseColor(input: unknown, what = '颜色'): RGB {
  if (typeof input === 'string') {
    const s = input.trim();
    let hex = s.startsWith('#') ? s.slice(1) : s;
    if (hex.length === 3) {
      hex = hex.split('').map((ch) => ch + ch).join('');
    }
    if (/^[0-9a-fA-F]{6}$/.test(hex)) {
      const n = parseInt(hex, 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }
    throw new SceneParseError(`${what}字符串无法识别: "${input}"（支持 #rgb / #rrggbb）`);
  }
  if (Array.isArray(input) && input.length >= 3) {
    let [r, g, b] = input.map(Number);
    if (![r, g, b].every((n) => Number.isFinite(n))) {
      throw new SceneParseError(`${what}包含非数值分量`);
    }
    // 全部分量都在 0..1 且至少一个 < 1，按归一化颜色解释。
    if (r <= 1 && g <= 1 && b <= 1 && (r < 1 || g < 1 || b < 1)) {
      r *= 255;
      g *= 255;
      b *= 255;
    }
    return [clamp255(Math.round(r)), clamp255(Math.round(g)), clamp255(Math.round(b))];
  }
  throw new SceneParseError(`${what}必须是 [r,g,b] 或 "#rrggbb"`);
}

function clamp255(n: number): number {
  return Math.max(0, Math.min(255, n));
}

function parseAlpha(input: unknown): number {
  const a = Number(input ?? 1);
  if (!Number.isFinite(a)) throw new SceneParseError('alpha/opacity 必须是数值');
  return Math.max(0, Math.min(1, a));
}

function parseSide(input: unknown): MaterialDef['side'] {
  if (input === 'front' || input === 'back' || input === 'double') return input;
  return 'double';
}

function normalizeMaterial(raw: unknown, fallbackId?: string): MaterialDef {
  if (typeof raw === 'string') {
    return { id: raw, name: raw, rgb: [200, 200, 200], alpha: 1, side: 'double' };
  }
  if (!raw || typeof raw !== 'object') {
    throw new SceneParseError('材质定义必须是 id 字符串或对象');
  }
  const m = raw as Record<string, unknown>;
  return {
    id: typeof m.id === 'string' ? m.id : fallbackId,
    name: typeof m.name === 'string' ? m.name : undefined,
    rgb: parseColor(m.rgb ?? m.color ?? [200, 200, 200], '材质 RGB'),
    alpha: parseAlpha(m.alpha ?? m.opacity ?? 1),
    side: parseSide(m.side ?? 'double'),
  };
}

function normalizeBackground(raw: SceneFile['background']): BackgroundDef {
  if (raw === undefined || raw === null) return { ...DEFAULT_BACKGROUND };
  if (Array.isArray(raw) || typeof raw === 'string') {
    return { kind: 'solid', rgb: parseColor(raw, '背景') };
  }
  const b = raw as unknown as Record<string, unknown>;
  const kind = b.kind === 'checker' ? 'checker' : 'solid';
  if (kind === 'checker') {
    return {
      kind,
      rgbA: parseColor(b.rgbA ?? b.a ?? [255, 255, 255], '棋盘背景 A'),
      rgbB: parseColor(b.rgbB ?? b.b ?? [205, 211, 220], '棋盘背景 B'),
      cellPx: Math.max(2, Math.round(Number(b.cellPx ?? 16))),
    };
  }
  return { kind, rgb: parseColor(b.rgb ?? b.color ?? DEFAULT_BACKGROUND.rgb, '背景') };
}

function normalizeCamera(raw: SceneFile['camera']): CameraState {
  const c: CameraState = { ...DEFAULT_CAMERA, target: [...DEFAULT_CAMERA.target] as Vec3 };
  if (!raw || typeof raw !== 'object') return c;
  const r = raw as Record<string, unknown>;
  if (r.mode === 'perspective' || r.mode === 'ortho') c.mode = r.mode;
  if (Array.isArray(r.target) && r.target.length >= 3) {
    c.target = [Number(r.target[0]), Number(r.target[1]), Number(r.target[2])];
  }
  const num = (key: keyof CameraState, min: number, max: number) => {
    const v = Number(r[key as string]);
    if (Number.isFinite(v)) (c[key] as number) = Math.max(min, Math.min(max, v));
  };
  num('yawDeg', -3600, 3600);
  num('pitchDeg', -89.9, 89.9);
  num('distance', 0.05, 1000);
  num('fovDeg', 5, 170);
  num('orthoHeight', 0.01, 10000);
  num('near', 0, 1000);
  num('far', 0.1, 100000);
  return c;
}

function materialKeyOf(m: MaterialDef): string {
  // 顶层/按 id 引用的材质走稳定 id；内联材质（解析时 id 形如 inline:...）
  // 用视觉参数签名，保证实例重排后分层键不变。
  if (m.id && !m.id.startsWith('inline:')) return `mat:${m.id}`;
  return `inline:${m.rgb.join(',')}|${m.alpha.toFixed(6)}|${m.side}`;
}

/** 解析场景 JSON 文本并构建世界三角形。sourceName 仅用于展示。 */
export function parseSceneJSON(text: string, sourceName = 'scene.json'): LoadedScene {
  let file: SceneFile;
  try {
    file = JSON.parse(text) as SceneFile;
  } catch (e) {
    throw new SceneParseError(`JSON 解析失败: ${(e as Error).message}`);
  }
  return parseSceneFile(file, sourceName);
}

export function parseSceneFile(file: SceneFile, sourceName = 'scene.json'): LoadedScene {
  if (!file || typeof file !== 'object') throw new SceneParseError('场景文件根节点必须是对象');
  if (!Array.isArray(file.meshes) || file.meshes.length === 0) {
    throw new SceneParseError('场景缺少 meshes：至少需要一个三角网格');
  }
  if (!Array.isArray(file.instances) || file.instances.length === 0) {
    throw new SceneParseError('场景缺少 instances：至少需要一个实例');
  }

  // 材质表：支持数组或 id->定义 的对象。
  const materialMap = new Map<string, MaterialDef>();
  if (Array.isArray(file.materials)) {
    for (const m of file.materials) {
      const def = normalizeMaterial(m);
      if (!def.id) throw new SceneParseError('materials 数组中的材质必须带 id');
      materialMap.set(def.id, def);
    }
  } else if (file.materials && typeof file.materials === 'object') {
    for (const [id, m] of Object.entries(file.materials)) {
      materialMap.set(id, normalizeMaterial(m, id));
    }
  }

  const meshMap = new Map<string, MeshDef>();
  for (const mesh of file.meshes) {
    if (!mesh || typeof mesh.id !== 'string') {
      throw new SceneParseError('每个 mesh 必须有字符串 id');
    }
    if (meshMap.has(mesh.id)) throw new SceneParseError(`mesh id 重复: ${mesh.id}`);
    if (!Array.isArray(mesh.positions) || mesh.positions.length < 9) {
      throw new SceneParseError(`mesh "${mesh.id}" 缺少 positions（至少 3 个顶点）`);
    }
    if (mesh.positions.length % 3 !== 0) {
      throw new SceneParseError(`mesh "${mesh.id}" positions 长度必须是 3 的倍数`);
    }
    if (mesh.indices !== undefined) {
      if (!Array.isArray(mesh.indices) || mesh.indices.length === 0 || mesh.indices.length % 3 !== 0) {
        throw new SceneParseError(`mesh "${mesh.id}" indices 必须是长度为 3 的倍数的整数数组`);
      }
      const vCount = mesh.positions.length / 3;
      for (const idx of mesh.indices) {
        if (!Number.isInteger(idx) || idx < 0 || idx >= vCount) {
          throw new SceneParseError(`mesh "${mesh.id}" 索引越界: ${String(idx)}（顶点数 ${vCount}）`);
        }
      }
    }
    meshMap.set(mesh.id, mesh);
  }

  const resolveMaterial = (ref: string | MaterialDef | undefined, owner: string): MaterialDef => {
    if (ref === undefined) return { rgb: [200, 200, 200], alpha: 1, side: 'double' };
    if (typeof ref === 'string') {
      const m = materialMap.get(ref);
      if (!m) throw new SceneParseError(`"${owner}" 引用了未知材质 id: ${ref}`);
      return m;
    }
    return normalizeMaterial(ref, `inline:${owner}`);
  };

  const triangles: WorldTriangle[] = [];
  const boundsMin: Vec3 = [Infinity, Infinity, Infinity];
  const boundsMax: Vec3 = [-Infinity, -Infinity, -Infinity];
  let buildId = 0;

  const expandIndices = (mesh: MeshDef): number[] => {
    if (mesh.indices) return mesh.indices;
    const triCount = mesh.positions.length / 9;
    return Array.from({ length: triCount * 3 }, (_, i) => i);
  };

  const instanceMatrix = (inst: InstanceDef): number[] => {
    if (Array.isArray(inst.matrix) && inst.matrix.length === 16) {
      return inst.matrix.map(Number);
    }
    const position: Vec3 = Array.isArray(inst.position) ? inst.position.map(Number) as Vec3 : [0, 0, 0];
    const rotation: Vec3 = Array.isArray(inst.rotationDeg)
      ? inst.rotationDeg.map(Number) as Vec3
      : [0, 0, 0];
    let scale: Vec3;
    if (inst.scale === undefined) scale = [1, 1, 1];
    else if (typeof inst.scale === 'number') scale = [inst.scale, inst.scale, inst.scale];
    else scale = inst.scale.map(Number) as Vec3;
    return composeInstanceMatrix(position, rotation, scale);
  };

  for (const inst of file.instances) {
    if (!inst || typeof inst.id !== 'string') {
      throw new SceneParseError('每个 instance 必须有字符串 id');
    }
    const mesh = meshMap.get(inst.mesh);
    if (!mesh) throw new SceneParseError(`实例 "${inst.id}" 引用了未知 mesh: ${inst.mesh}`);
    const material = resolveMaterial(inst.material ?? mesh.material, `实例 "${inst.id}"`);
    const matrix = instanceMatrix(inst);
    const indices = expandIndices(mesh);
    const pos = mesh.positions;

    const worldVertex = (vertexIndex: number): Vec3 =>
      transformPoint(matrix, [pos[vertexIndex * 3], pos[vertexIndex * 3 + 1], pos[vertexIndex * 3 + 2]]);

    for (let t = 0; t < indices.length; t += 3) {
      const ia = indices[t];
      const ib = indices[t + 1];
      const ic = indices[t + 2];
      const a = worldVertex(ia);
      const b = worldVertex(ib);
      const c = worldVertex(ic);
      const normal = v3.normalize(v3.cross(v3.sub(b, a), v3.sub(c, a)));
      for (const p of [a, b, c]) {
        for (let k = 0; k < 3; k++) {
          if (p[k] < boundsMin[k]) boundsMin[k] = p[k];
          if (p[k] > boundsMax[k]) boundsMax[k] = p[k];
        }
      }
      triangles.push({
        buildId: buildId++,
        instanceId: inst.id,
        instanceName: inst.name ?? inst.id,
        meshId: mesh.id,
        meshName: mesh.name ?? mesh.id,
        triIndex: t / 3,
        a,
        b,
        c,
        normal,
        materialKey: materialKeyOf(material),
        material,
      });
    }
  }

  if (triangles.length === 0) throw new SceneParseError('场景没有生成任何三角形');
  const center: Vec3 = [
    (boundsMin[0] + boundsMax[0]) / 2,
    (boundsMin[1] + boundsMax[1]) / 2,
    (boundsMin[2] + boundsMax[2]) / 2,
  ];
  let radius = 0;
  for (const p of [boundsMin, boundsMax]) {
    radius = Math.max(radius, v3.length(v3.sub(p, center)));
  }

  return {
    name: typeof file.name === 'string' && file.name ? file.name : sourceName,
    sourceName,
    background: normalizeBackground(file.background),
    fixedCamera: normalizeCamera(file.camera),
    materialMap,
    meshMap,
    instances: file.instances,
    triangles,
    boundsMin,
    boundsMax,
    boundsRadius: Math.max(radius, 0.01),
  };
}

/**
 * 重排实例数组后重建世界三角形。实例对象本身不变（id/材质/变换随对象走），
 * 因此仅改变构建顺序；渲染结果必须与顺序无关（由测试与对照脚本验证）。
 */
export function rebuildWorldForOrder(scene: LoadedScene, orderedInstances: InstanceDef[]): LoadedScene {
  const fileLike: SceneFile = {
    name: scene.name,
    background: scene.background,
    camera: scene.fixedCamera,
    materials: Array.from(scene.materialMap.values()),
    meshes: Array.from(scene.meshMap.values()),
    instances: orderedInstances,
  };
  return parseSceneFile(fileLike, scene.sourceName);
}
