// 检查器主流程：读入原始 JSON → 校验归一化 → 排样 → 密度 → 组装结果。
// CLI、测试与（未来的）其他入口都调用 runCheck，返回的 result 同时驱动
// JSON/CSV 导出、Markdown 报告与自包含 Canvas 预览。

import { validateInput } from './schema.js';
import { packInstances, summarizeSheet } from './packer.js';
import { evaluateInstanceDensity } from './density.js';
import { mapModuleToPlacement } from './uv.js';

export const RESULT_FORMAT = 'lightmap-check-result/v1';
export const UV_EXPORT_FORMAT = 'lightmap-uv-export/v1';

/**
 * @param {object} raw 输入 JSON（已 parse）
 * @param {{now?: string, inputName?: string}} [options]
 */
export function runCheck(raw, options = {}) {
  const validation = validateInput(raw);
  const { config } = validation;

  const validInstances = validation.instances.filter((inst) => inst.valid && inst.module?.valid && inst.module?.island);
  const entries = validInstances.map((inst) => ({
    instance: inst,
    module: inst.module,
    island: inst.module.island,
  }));

  const { sheets, unplaced } = packInstances(entries, config);

  const placementByInstance = new Map();
  for (const sheet of sheets) {
    for (const placement of sheet.placements) {
      placementByInstance.set(placement.instanceId, { ...placement, sheetNumber: sheet.sheetNumber });
    }
  }
  const unplacedByInstance = new Map(unplaced.map((u) => [u.instanceId, u]));

  // 图幅预览几何（含每个顶点的新 UV 与原始 UV）
  const sheetViews = sheets.map((sheet) => ({
    sheetNumber: sheet.sheetNumber,
    width: config.atlasWidth,
    height: config.atlasHeight,
    summary: summarizeSheet(sheet, config),
    islands: sheet.placements.map((placement) => {
      const module = validation.modules.find((m) => m.id === placement.moduleId);
      const mapped = mapModuleToPlacement(module, placement, config);
      const density = evaluateInstanceDensity({
        instance: validation.instances.find((i) => i.id === placement.instanceId),
        module,
        island: module.island,
        config,
      });
      return {
        instanceId: placement.instanceId,
        moduleId: placement.moduleId,
        moduleName: module.name,
        label: placement.label,
        sheetNumber: sheet.sheetNumber,
        packRotationDeg: placement.packRotationDeg,
        contentRect: { x: placement.x, y: placement.y, width: placement.width, height: placement.height },
        contour: mapped.contour,
        vertices: mapped.vertices,
        density: {
          measuredTpm: density.measuredTpm,
          deviationPct: density.deviationPct,
          status: density.status,
        },
      };
    }),
  }));

  // 实例导出记录：严格按输入 instances 顺序，保证两个同源实例各自一条、可分别烘焙
  const instanceRecords = [];
  for (const inst of validation.instances) {
    if (!inst.valid || !inst.module?.valid) continue;
    const mod = inst.module;
    const density = evaluateInstanceDensity({ instance: inst, module: mod, island: mod.island, config });
    const placement = placementByInstance.get(inst.id);

    if (!placement) {
      const u = unplacedByInstance.get(inst.id);
      instanceRecords.push({
        instanceId: inst.id,
        moduleId: mod.id,
        moduleName: mod.name,
        label: inst.label,
        status: 'unplaced',
        unplacedReason: u?.reason ?? 'unknown',
        unplacedDetail: u?.detail ?? null,
        world: inst.world,
        density,
        vertices: mod.outlineNodes.map((node) => {
          const sourceVertex = mod.vertexById.get(node.vertexId);
          return {
            vertexId: node.vertexId,
            originalUv: sourceVertex?.uv ? [...sourceVertex.uv] : null,
            lightmapUv: null,
            atlasPixel: null,
          };
        }),
      });
      continue;
    }

    const mapped = mapModuleToPlacement(mod, placement, config);
    instanceRecords.push({
      instanceId: inst.id,
      moduleId: mod.id,
      moduleName: mod.name,
      label: inst.label,
      status: 'placed',
      sheetIndex: placement.sheetIndex,
      sheetNumber: placement.sheetNumber,
      packRotationDeg: placement.packRotationDeg,
      contentRect: {
        x: placement.x,
        y: placement.y,
        width: placement.width,
        height: placement.height,
      },
      world: inst.world,
      density,
      vertices: mapped.vertices,
    });
  }

  const blocked = validation.instances
    .filter((inst) => !inst.valid)
    .map((inst) => ({
      instanceId: inst.id ?? null,
      moduleId: inst.moduleId ?? null,
      label: inst.label ?? inst.id ?? '(无 id)',
      issues: inst.issues,
    }));

  const invalidModules = validation.modules
    .filter((mod) => !mod.valid)
    .map((mod) => ({ id: mod.id ?? null, name: mod.name ?? mod.id, issues: mod.issues }));

  const errorIssues = validation.issues.filter((i) => i.level === 'error');
  const warningIssues = validation.issues.filter((i) => i.level === 'warning');
  const densityRows = instanceRecords.map((r) => r.density).filter(Boolean);

  const result = {
    format: RESULT_FORMAT,
    tool: 'lightmap-checker',
    generatedAt: options.now ?? new Date().toISOString(),
    inputName: options.inputName ?? 'input.json',
    convention: {
      uvOrigin: 'bottom-left',
      u: 'atlasPixel.x / atlasWidth',
      v: '1 - atlasPixel.y / atlasHeight',
      atlasPixelOrigin: 'top-left (y 向下，Canvas 惯例)',
      originalUvPreserved: true,
    },
    config,
    summary: {
      moduleCount: validation.modules.length,
      validModuleCount: validation.modules.filter((m) => m.valid).length,
      instanceCount: validation.instances.length,
      placedCount: instanceRecords.filter((r) => r.status === 'placed').length,
      unplacedCount: unplaced.length,
      blockedCount: blocked.length,
      sheetUsedCount: sheets.length,
      maxSheets: config.maxSheets,
      errorIssueCount: errorIssues.length,
      warningIssueCount: warningIssues.length,
      densityFailCount: densityRows.filter((d) => d.status === 'fail').length,
    },
    sheets: sheetViews,
    instances: instanceRecords,
    unplaced,
    blocked,
    invalidModules,
    issues: validation.issues,
    density: densityRows,
  };

  return result;
}

/** 组装对外交换用的 lightmap-uv 导出对象（图幅编号 + 每顶点新 UV + 原 UV 留档）。 */
export function buildUvExport(result) {
  return {
    format: UV_EXPORT_FORMAT,
    generatedAt: result.generatedAt,
    inputName: result.inputName,
    convention: result.convention,
    config: result.config,
    atlases: result.sheets.map((s) => ({
      sheetNumber: s.sheetNumber,
      width: s.width,
      height: s.height,
      islandCount: s.summary.islandCount,
      areaUsage: s.summary.areaUsage,
    })),
    instances: result.instances.map((rec) => ({
      instanceId: rec.instanceId,
      moduleId: rec.moduleId,
      moduleName: rec.moduleName,
      label: rec.label,
      status: rec.status,
      sheetNumber: rec.sheetNumber ?? null,
      packRotationDeg: rec.packRotationDeg ?? null,
      contentRect: rec.contentRect ?? null,
      world: rec.world ?? null,
      density: rec.density ? {
        targetTpm: rec.density.targetTpm,
        measuredTpm: rec.density.measuredTpm,
        deviationPct: rec.density.deviationPct,
        status: rec.density.status,
      } : null,
      vertices: rec.vertices.map((v) => ({
        vertexId: v.vertexId,
        originalUv: v.originalUv,
        lightmapUv: v.lightmapUv,
        atlasPixel: v.atlasPixel,
      })),
    })),
    unplaced: result.unplaced,
    inputIssues: result.issues,
  };
}
