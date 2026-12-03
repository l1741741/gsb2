// 输入 JSON 的校验与归一化。
// 设计原则：
//  - 内容层面的问题（零面积、对应关系缺失、未知模块等）收集为 issues，不抛异常，
//    合法实例照常排样并在报告/预览中标明原因；
//  - 只有根结构或 config 无法成立时才抛出 InputError（CLI 以非零码退出）；
//  - 顶点自带的原始 UV（角色/材质使用）原样保留，任何流程都不修改。

import { boundingBox, polygonArea } from './geometry.js';

export const INPUT_FORMAT = 'lightmap-check-input/v1';

export const DEFAULT_CONFIG = Object.freeze({
  texelsPerMeter: 64, // 每米纹素数（目标密度）
  atlasWidth: 1024, // 单张图幅宽（纹素）
  atlasHeight: 1024, // 单张图幅高（纹素）
  maxSheets: 2, // 图幅张数上限
  paddingTexels: 4, // 轮廓之间 / 轮廓与图幅边缘的净间隔（纹素）
  integerAlign: true, // 内容盒按整数纹素取整、排放原点落在整数纹素
  allowRotation: true, // 排样时允许 90° 旋转
  densityTolerance: 0.05, // 密度偏差容差（相对值，0.05 = ±5%）
});

export class InputError extends Error {
  constructor(message, issues = []) {
    super(message);
    this.name = 'InputError';
    this.issues = issues;
  }
}

function issue(level, code, target, message, extra = {}) {
  return { level, code, target, message, ...extra };
}

function asFinitePositive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** 归一化并校验 config；返回 { config, issues }。config 总可用于后续计算（缺省补默认）。 */
export function normalizeConfig(rawConfig = {}) {
  const issues = [];
  if (rawConfig === undefined || rawConfig === null) rawConfig = {};
  if (typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    throw new InputError('config 必须是对象', [
      issue('error', 'bad-config', 'config', 'config 字段必须是对象'),
    ]);
  }
  const cfg = { ...DEFAULT_CONFIG, ...rawConfig };

  const numberField = (key, { integer = false, min = 0, positive = false } = {}) => {
    const v = cfg[key];
    const invalid =
      typeof v !== 'number' ||
      !Number.isFinite(v) ||
      (positive ? v <= 0 : v < min);
    if (invalid) {
      issues.push(
        issue('error', 'bad-config', `config.${key}`, `${key} 必须是${positive ? '大于 0' : `不小于 ${min}`} 的有限数字，实际为 ${JSON.stringify(v)}`),
      );
      cfg[key] = DEFAULT_CONFIG[key];
      return;
    }
    if (integer && !Number.isInteger(v)) {
      issues.push(
        issue('warning', 'config-not-integer', `config.${key}`, `${key}=${v} 不是整数，已按四舍五入处理`),
      );
      cfg[key] = Math.round(v);
    }
  };

  numberField('texelsPerMeter', { positive: true });
  numberField('atlasWidth', { integer: true, min: 1 });
  numberField('atlasHeight', { integer: true, min: 1 });
  numberField('maxSheets', { integer: true, min: 1 });
  numberField('paddingTexels', { integer: true, min: 0 });
  numberField('densityTolerance', { min: 0 });

  if (typeof cfg.integerAlign !== 'boolean') {
    issues.push(
      issue('warning', 'bad-config', 'config.integerAlign', `integerAlign 必须是布尔值，已按默认 true 处理`),
    );
    cfg.integerAlign = true;
  }
  if (typeof cfg.allowRotation !== 'boolean') {
    issues.push(
      issue('warning', 'bad-config', 'config.allowRotation', `allowRotation 必须是布尔值，已按默认 true 处理`),
    );
    cfg.allowRotation = true;
  }
  return { config: cfg, issues };
}

function normalizeSize(rawSize, target) {
  if (Array.isArray(rawSize) && rawSize.length === 2) {
    return { width: rawSize[0], height: rawSize[1] };
  }
  if (rawSize && typeof rawSize === 'object') {
    return { width: rawSize.width, height: rawSize.height };
  }
  return { width: undefined, height: undefined };
}

/**
 * 校验并归一化整份输入。
 * 返回 { config, modules, instances, issues }；modules/instances 保留原始顺序与内部标记。
 */
export function validateInput(raw) {
  const issues = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InputError('输入 JSON 根节点必须是对象');
  }
  if (raw.format !== undefined && typeof raw.format === 'string' && raw.format !== INPUT_FORMAT) {
    issues.push(
      issue('warning', 'format-version', 'format', `未识别的 format=${raw.format}，按 ${INPUT_FORMAT} 继续解析`),
    );
  }

  const { config, issues: configIssues } = normalizeConfig(raw.config);
  issues.push(...configIssues);
  if (configIssues.some((i) => i.level === 'error')) {
    throw new InputError('config 存在错误，无法继续排样', configIssues);
  }

  if (!Array.isArray(raw.modules)) {
    throw new InputError('输入缺少 modules 数组（图块定义）');
  }
  if (!Array.isArray(raw.instances)) {
    throw new InputError('输入缺少 instances 数组（图块摆放实例）');
  }

  const modules = [];
  const moduleIds = new Set();

  raw.modules.forEach((rawModule, moduleIndex) => {
    const target = rawModule?.id ?? `modules[${moduleIndex}]`;
    const moduleIssues = [];
    const mod = {
      id: undefined,
      name: undefined,
      sizeMeters: { width: undefined, height: undefined },
      outlineNodes: [],
      vertices: [],
      vertexById: new Map(),
      bbox: null,
      area: 0,
      valid: false,
      island: null,
      issues: moduleIssues,
    };

    if (!rawModule || typeof rawModule !== 'object' || Array.isArray(rawModule)) {
      moduleIssues.push(issue('error', 'bad-module', target, `modules[${moduleIndex}] 必须是对象`));
      modules.push(mod);
      return;
    }

    mod.id = typeof rawModule.id === 'string' && rawModule.id.trim() ? rawModule.id.trim() : undefined;
    if (!mod.id) {
      moduleIssues.push(issue('error', 'missing-module-id', target, `modules[${moduleIndex}] 缺少非空字符串 id`));
    } else if (moduleIds.has(mod.id)) {
      moduleIssues.push(issue('error', 'duplicate-module-id', mod.id, `模块 id「${mod.id}」重复定义`));
    } else {
      moduleIds.add(mod.id);
    }
    mod.name = typeof rawModule.name === 'string' && rawModule.name.trim() ? rawModule.name.trim() : mod.id;

    // 实际尺寸
    const size = normalizeSize(rawModule.sizeMeters, target);
    mod.sizeMeters = size;
    if (!asFinitePositive(size.width)) {
      moduleIssues.push(
        issue('error', 'invalid-size', target, `sizeMeters.width 必须是正数（米），实际为 ${JSON.stringify(rawModule.sizeMeters)}`),
      );
    }
    if (!asFinitePositive(size.height)) {
      moduleIssues.push(
        issue('error', 'invalid-size', target, `sizeMeters.height 必须是正数（米），实际为 ${JSON.stringify(rawModule.sizeMeters)}`),
      );
    }

    // 顶点表与原始 UV（原样保留）
    const rawVertices = rawModule.vertices;
    if (!Array.isArray(rawVertices) || rawVertices.length === 0) {
      moduleIssues.push(issue('error', 'missing-vertices', target, '模块缺少 vertices 顶点表（顶点 id 与原始 UV 对应关系）'));
    } else {
      const vertexIds = new Set();
      rawVertices.forEach((v, vi) => {
        if (!v || typeof v !== 'object') {
          moduleIssues.push(issue('error', 'bad-vertex', target, `vertices[${vi}] 必须是对象`));
          return;
        }
        const vid = typeof v.id === 'string' ? v.id : undefined;
        if (!vid) {
          moduleIssues.push(issue('error', 'missing-vertex-id', target, `vertices[${vi}] 缺少 id`));
        } else if (vertexIds.has(vid)) {
          moduleIssues.push(issue('error', 'duplicate-vertex-id', target, `顶点 id「${vid}」在模块内重复`));
        } else {
          vertexIds.add(vid);
        }
        const uv = v.uv;
        if (!Array.isArray(uv) || uv.length !== 2 || !uv.every((n) => typeof n === 'number' && Number.isFinite(n))) {
          moduleIssues.push(
            issue('error', 'missing-uv', target, `顶点「${vid ?? vi}」缺少有效的原始 uv=[u,v]（任意数值范围均可，会原样保留）`),
          );
        }
        const record = { id: vid ?? `__bad_${vi}`, uv: Array.isArray(uv) ? [...uv] : null };
        mod.vertices.push(record);
        if (vid) mod.vertexById.set(vid, record);
      });
    }

    // 轮廓节点 + 顶点对应
    const rawOutline = rawModule.outline;
    if (!Array.isArray(rawOutline) || rawOutline.length === 0) {
      moduleIssues.push(issue('error', 'missing-outline', target, '模块缺少 outline 局部二维轮廓（有序点列）'));
    } else {
      rawOutline.forEach((node, ni) => {
        let p = null;
        let refId = null;
        if (Array.isArray(node)) {
          p = node;
          // 数组简写形式：按序号与 vertices 对应
          refId = mod.vertices[ni]?.id ?? null;
        } else if (node && typeof node === 'object') {
          p = node.p;
          refId = typeof node.vertex === 'string' ? node.vertex : null;
        }
        if (!Array.isArray(p) || p.length !== 2 || !p.every((n) => typeof n === 'number' && Number.isFinite(n))) {
          moduleIssues.push(
            issue('error', 'bad-outline-point', target, `outline[${ni}] 的坐标必须是两个有限数字 [x,y]，实际为 ${JSON.stringify(node)}`),
          );
          return;
        }
        if (!refId) {
          moduleIssues.push(
            issue('error', 'missing-correspondence', target, `outline[${ni}] 未通过 vertex 字段给出顶点对应关系`),
          );
          return;
        }
        if (!mod.vertexById.has(refId)) {
          moduleIssues.push(
            issue('error', 'unresolved-vertex', target, `outline[${ni}] 引用的顶点「${refId}」不在 vertices 表中（对应关系不全）`, {
              nodeIndex: ni,
              vertexRef: refId,
              reason: '轮廓节点必须能对应到一个带原始 UV 的网格顶点',
              suggestion: '在 vertices 中补全该顶点及其原始 UV，或修正 outline 的 vertex 引用',
            }),
          );
          return;
        }
        mod.outlineNodes.push({ index: ni, vertexId: refId, p: [p[0], p[1]] });
      });
    }

    // 几何检查
    const outlinePoints = mod.outlineNodes.map((n) => n.p);
    if (outlinePoints.length > 0 && outlinePoints.length < 3) {
      moduleIssues.push(
        issue('error', 'outline-too-few-points', target, `轮廓只有 ${outlinePoints.length} 个有效节点，多边形至少需要 3 个`),
      );
    }
    if (outlinePoints.length >= 3) {
      mod.area = polygonArea(outlinePoints);
      mod.bbox = boundingBox(outlinePoints);
      if (mod.area <= 1e-9) {
        moduleIssues.push(
          issue('error', 'zero-area', target, '轮廓面积为 0：所有节点共线或重复，该图块没有可烘焙的表面', {
            reason: '零面积多边形无法分配纹素，也无法生成有意义的光照 UV',
            suggestion: '检查切平面轮廓数据，去除重复/共线点或补回斜边宽度',
          }),
        );
      } else if (mod.bbox.width <= 1e-9 || mod.bbox.height <= 1e-9) {
        moduleIssues.push(issue('error', 'degenerate-bounds', target, '轮廓包围盒某一方向尺寸为 0'));
      }
      if (
        asFinitePositive(size.width) &&
        asFinitePositive(size.height) &&
        mod.bbox &&
        mod.area > 1e-9
      ) {
        const relW = Math.abs(mod.bbox.width - size.width) / size.width;
        const relH = Math.abs(mod.bbox.height - size.height) / size.height;
        if (relW > 0.02 || relH > 0.02) {
          moduleIssues.push(
            issue('warning', 'size-mismatch', target,
              `声明实际尺寸 ${size.width}×${size.height}m 与轮廓包围盒 ${mod.bbox.width.toFixed(3)}×${mod.bbox.height.toFixed(3)}m 偏差超过 2%`,
              { relWidth: relW, relHeight: relH, suggestion: '统一轮廓坐标单位与 sizeMeters，密度检查会按声明尺寸核算' }),
          );
        }
      }
    }

    mod.valid = moduleIssues.every((i) => i.level !== 'error');
    issues.push(...moduleIssues);
    modules.push(mod);
  });

  const instances = [];
  const instanceIds = new Set();
  raw.instances.forEach((rawInstance, instanceIndex) => {
    const target = rawInstance?.id ?? `instances[${instanceIndex}]`;
    const instIssues = [];
    const inst = {
      id: undefined,
      moduleId: undefined,
      label: undefined,
      world: null,
      issues: instIssues,
      valid: false,
      module: null,
    };
    if (!rawInstance || typeof rawInstance !== 'object' || Array.isArray(rawInstance)) {
      instIssues.push(issue('error', 'bad-instance', target, `instances[${instanceIndex}] 必须是对象`));
      issues.push(...instIssues);
      instances.push(inst);
      return;
    }
    inst.id = typeof rawInstance.id === 'string' && rawInstance.id.trim() ? rawInstance.id.trim() : undefined;
    if (!inst.id) {
      instIssues.push(issue('error', 'missing-instance-id', target, `instances[${instanceIndex}] 缺少非空字符串 id`));
    } else if (instanceIds.has(inst.id)) {
      instIssues.push(issue('error', 'duplicate-instance-id', inst.id, `实例 id「${inst.id}」重复`));
    } else {
      instanceIds.add(inst.id);
    }
    inst.moduleId = typeof rawInstance.moduleId === 'string' ? rawInstance.moduleId : undefined;
    if (!inst.moduleId) {
      instIssues.push(issue('error', 'missing-module-ref', target, '实例缺少 moduleId'));
    } else {
      const mod = modules.find((m) => m.id === inst.moduleId);
      if (!mod) {
        instIssues.push(
          issue('error', 'unknown-module', target, `实例引用的模块「${inst.moduleId}」不存在`, {
            moduleId: inst.moduleId,
            suggestion: '先在 modules 中定义该图块，或修正 moduleId 拼写',
          }),
        );
      } else {
        inst.module = mod;
        if (!mod.valid) {
          instIssues.push(
            issue('error', 'module-invalid', target, `实例所属模块「${mod.id}」存在输入错误，不能排样`, {
              moduleId: mod.id,
              reason: '模块级校验未通过（见输入问题列表中该模块的条目）',
            }),
          );
        }
      }
    }
    inst.label = typeof rawInstance.label === 'string' && rawInstance.label.trim() ? rawInstance.label.trim() : inst.id;
    if (rawInstance.world !== undefined) {
      const w = rawInstance.world;
      const posOk = w && typeof w === 'object' && Array.isArray(w.position) &&
        w.position.length === 3 && w.position.every((n) => typeof n === 'number' && Number.isFinite(n));
      const rotOk = w.rotationDeg === undefined || (typeof w.rotationDeg === 'number' && Number.isFinite(w.rotationDeg));
      if (!posOk || !rotOk) {
        instIssues.push(issue('warning', 'bad-world', target, 'world 字段应为 { position:[x,y,z], rotationDeg? }，已忽略摆放元数据'));
      } else {
        inst.world = { position: [...w.position], rotationDeg: w.rotationDeg ?? 0 };
      }
    }
    inst.valid = instIssues.every((i) => i.level !== 'error');
    issues.push(...instIssues);
    instances.push(inst);
  });

  // 为合法模块构造纹素岛几何（统一比例，绝不做非等比拉伸）
  for (const mod of modules) {
    if (!mod.valid) continue;
    const tpm = config.texelsPerMeter;
    const targetW = mod.sizeMeters.width * tpm;
    const targetH = mod.sizeMeters.height * tpm;
    const IW = config.integerAlign ? Math.max(1, Math.round(targetW)) : targetW;
    const IH = config.integerAlign ? Math.max(1, Math.round(targetH)) : targetH;
    const bb = mod.bbox;
    // 统一缩放系数：x/y 共用同一个 k，保证斜边与比例不被拉长；
    // 若声明尺寸与轮廓包围盒不一致，按 contain 方式居中，多余空间留作空白并由密度检查体现。
    const k = Math.min(IW / bb.width, IH / bb.height);
    const mappedW = bb.width * k;
    const mappedH = bb.height * k;
    const offsetX = (IW - mappedW) / 2;
    const offsetY = (IH - mappedH) / 2;
    const canonicalPoints = mod.outlineNodes.map((node) => {
      const qx = (node.p[0] - bb.minX) * k + offsetX;
      const qy = (node.p[1] - bb.minY) * k + offsetY;
      return { vertexId: node.vertexId, c: [qx, qy] };
    });
    mod.island = {
      contentWidth: IW,
      contentHeight: IH,
      scaleK: k,
      canonicalPoints,
      mappedSpan: { width: mappedW, height: mappedH },
    };
  }

  return { config, modules, instances, issues };
}

/** 供报告/预览使用的扁平问题列表（按严重度与出现顺序）。 */
export function flattenIssues(validation) {
  return validation.issues;
}
