// 变形求解核心（同构、无 DOM、无第三方依赖）。
//
// 模型：输出规范域 (u,v)∈[0,1]^2（u 向右、v 向下）上铺设结构化网格，
// 网格坐标可为非均匀（uCoords/vCoords 包含每条辅助线的目标位置）。
// 网格顶点坐标是【源 PNG 像素坐标】；映射 S(u,v) 由网格双线性插值给出，
// 即“校正输出像素 -> 源图采样位置”。
//
// 约束系统由 guide-mesh.buildGuideSystem 构造：辅助线对齐的行/列节点为直接锚点，
// 横纵折线交点为共享强锚点，外加曲率正则与单位先验；
// 未知量交错排列 z=[x0,y0,x1,y1,...]，用正规方程 + Jacobi 预条件 CG 求解。
// 折叠防护：解若存在非正面积单元，追加单元面积下界屏障做少量 Gauss-Newton 精修。

import {
  rootMeanSquare, mean, median, clamp, distancePointToSegment, resamplePolyline,
} from './geometry.js';
import { DEFAULT_SETTINGS } from './project.js';
import { sampleGuideConstraints } from './guides.js';
import { buildGuideSystem } from './guide-mesh.js';

export function meshNodeCount(cols, rows) {
  return (cols + 1) * (rows + 1);
}

export function nodeId(cols, i, j) {
  return j * (cols + 1) + i;
}

function coordinateCellIndex(coords, value) {
  const segments = coords.length - 1;
  if (value <= coords[0]) return 0;
  if (value >= coords[segments]) return segments - 1;
  let lo = 0;
  let hi = segments;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (coords[mid] <= value) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** 规范坐标 (u,v) 处的双线性权重（支持非均匀 uCoords/vCoords）。 */
export function bilinearWeights(u, v, cols, rows, uCoords = null, vCoords = null) {
  let i;
  let j;
  let a;
  let b;
  if (uCoords && vCoords) {
    i = coordinateCellIndex(uCoords, clamp(u, 0, 1));
    j = coordinateCellIndex(vCoords, clamp(v, 0, 1));
    const du = uCoords[i + 1] - uCoords[i] || 1;
    const dv = vCoords[j + 1] - vCoords[j] || 1;
    a = clamp((u - uCoords[i]) / du, 0, 1);
    b = clamp((v - vCoords[j]) / dv, 0, 1);
  } else {
    const fx = clamp(u * cols, 0, cols - 1e-9);
    const fy = clamp(v * rows, 0, rows - 1e-9);
    i = Math.floor(fx);
    j = Math.floor(fy);
    a = fx - i;
    b = fy - j;
  }
  const id00 = nodeId(cols, i, j);
  const id10 = nodeId(cols, i + 1, j);
  const id01 = nodeId(cols, i, j + 1);
  const id11 = nodeId(cols, i + 1, j + 1);
  return [
    { id: id00, w: (1 - a) * (1 - b) },
    { id: id10, w: a * (1 - b) },
    { id: id01, w: (1 - a) * b },
    { id: id11, w: a * b },
  ];
}

export function createMesh(cols, rows, xs, ys, coords = null) {
  return {
    cols,
    rows,
    mx: xs instanceof Float64Array ? xs : Float64Array.from(xs),
    my: ys instanceof Float64Array ? ys : Float64Array.from(ys),
    uCoords: coords?.uCoords ?? null,
    vCoords: coords?.vCoords ?? null,
  };
}

export function meshToZ(mesh) {
  const n = mesh.mx.length;
  const z = new Float64Array(2 * n);
  for (let id = 0; id < n; id += 1) {
    z[2 * id] = mesh.mx[id];
    z[2 * id + 1] = mesh.my[id];
  }
  return z;
}

export function zToMesh(z, system) {
  const { cols, gridRows: rows, uCoords, vCoords } = system;
  const n = meshNodeCount(cols, rows);
  const mx = new Float64Array(n);
  const my = new Float64Array(n);
  for (let id = 0; id < n; id += 1) {
    mx[id] = z[2 * id];
    my[id] = z[2 * id + 1];
  }
  return createMesh(cols, rows, mx, my, { uCoords, vCoords });
}

/** 在网格上映射规范坐标，返回源像素坐标与所在单元。 */
export function sampleMesh(mesh, u, v) {
  const { cols, rows, mx, my, uCoords, vCoords } = mesh;
  const weights = bilinearWeights(u, v, cols, rows, uCoords, vCoords);
  let x = 0;
  let y = 0;
  for (const { id, w } of weights) {
    x += mx[id] * w;
    y += my[id] * w;
  }
  const ci = coordinateCellIndex(uCoords ?? uniformCoords(cols), clamp(u, 0, 1));
  const cj = coordinateCellIndex(vCoords ?? uniformCoords(rows), clamp(v, 0, 1));
  return { x, y, ci, cj, weights };
}

function uniformCoords(segments) {
  return Array.from({ length: segments + 1 }, (_, i) => i / segments);
}

function dotEntries(entries, z) {
  let sum = 0;
  for (const e of entries) sum += e.w * z[e.k];
  return sum;
}

function vectorNorm(values) {
  let sumSquares = 0;
  for (let i = 0; i < values.length; i += 1) sumSquares += values[i] * values[i];
  return Math.sqrt(sumSquares);
}

/**
 * 解最小二乘 min ||J z - b||²（行式存储）。
 * 正规方程 JᵀJ z = Jᵀb，Jacobi 预条件共轭梯度。
 */
export function solveLeastSquares(rows, n, options = {}) {
  const tolerance = options.tolerance ?? 1e-10;
  const maxIterations = options.maxIterations ?? 3000;
  const m = rows.length;

  const diag = new Float64Array(n);
  const rhs = new Float64Array(n);
  for (const row of rows) {
    for (const e of row.entries) {
      diag[e.k] += e.w * e.w;
      rhs[e.k] += e.w * row.b;
    }
  }

  const matvecNormal = (z) => {
    const kz = new Float64Array(m);
    for (let r = 0; r < m; r += 1) kz[r] = dotEntries(rows[r].entries, z);
    const out = new Float64Array(n);
    for (let r = 0; r < m; r += 1) {
      const value = kz[r];
      if (value === 0) continue;
      for (const e of rows[r].entries) out[e.k] += e.w * value;
    }
    return out;
  };

  const z = new Float64Array(n);
  const residual = rhs.slice();
  const precond = new Float64Array(n);
  const direction = new Float64Array(n);
  for (let k = 0; k < n; k += 1) {
    precond[k] = residual[k] / (diag[k] > 1e-18 ? diag[k] : 1);
    direction[k] = precond[k];
  }
  let rz = 0;
  for (let k = 0; k < n; k += 1) rz += residual[k] * precond[k];
  const rhsNorm = vectorNorm(rhs) || 1;

  let iterations = 0;
  let converged = false;
  let normalResidual = vectorNorm(residual);

  for (; iterations < maxIterations; iterations += 1) {
    const az = matvecNormal(direction);
    let pAp = 0;
    for (let k = 0; k < n; k += 1) pAp += direction[k] * az[k];
    if (!(pAp > 1e-30)) break;
    const alpha = rz / pAp;
    for (let k = 0; k < n; k += 1) {
      z[k] += alpha * direction[k];
      residual[k] -= alpha * az[k];
    }
    normalResidual = vectorNorm(residual);
    if (normalResidual <= tolerance * rhsNorm) {
      converged = true;
      iterations += 1;
      break;
    }
    const newPrecond = new Float64Array(n);
    let rzNew = 0;
    for (let k = 0; k < n; k += 1) {
      newPrecond[k] = residual[k] / (diag[k] > 1e-18 ? diag[k] : 1);
      rzNew += residual[k] * newPrecond[k];
    }
    if (!(rzNew > 0)) break;
    const beta = rzNew / (rz || 1);
    for (let k = 0; k < n; k += 1) {
      direction[k] = newPrecond[k] + beta * direction[k];
    }
    precond.set(newPrecond);
    rz = rzNew;
  }

  return { z, iterations, converged, normalResidual, rhsNorm };
}

/** 构建引导对齐系统并求解网格。 */
export function solveMesh(guides, imageWidth, imageHeight, settings = {}) {
  const s = { ...DEFAULT_SETTINGS, ...settings };
  const system = buildGuideSystem(guides, imageWidth, imageHeight, s);
  const solved = solveLeastSquares(system.rows, system.n, {
    tolerance: s.cgTolerance,
    maxIterations: s.cgMaxIterations,
  });
  const mesh = zToMesh(solved.z, system);
  return {
    mesh,
    system,
    solver: {
      iterations: solved.iterations,
      converged: solved.converged,
      normalResidual: solved.normalResidual,
      rowCount: system.rows.length,
      variableCount: system.n,
      anchorCount: system.anchorCount,
      crossingCount: system.crossingCount,
    },
  };
}

// ---- 网格分析与误差统计 ----

/** 计算四边形有向面积的两倍（screen 坐标 y 向下；正号表示与规范域同向）。 */
export function cellArea2(mesh, i, j) {
  const { cols, mx, my } = mesh;
  const ids = [
    nodeId(cols, i, j),
    nodeId(cols, i + 1, j),
    nodeId(cols, i + 1, j + 1),
    nodeId(cols, i, j + 1),
  ];
  const xs = ids.map((id) => mx[id]);
  const ys = ids.map((id) => my[id]);
  let area2 = 0;
  for (let k = 0; k < 4; k += 1) {
    const next = (k + 1) % 4;
    area2 += xs[k] * ys[next] - ys[k] * xs[next];
  }
  return area2;
}

/** 单元双线性映射在中心处的 Jacobian 行列式。 */
export function cellCenterJacobian(mesh, i, j) {
  const { cols, mx, my } = mesh;
  const v00 = { x: mx[nodeId(cols, i, j)], y: my[nodeId(cols, i, j)] };
  const v10 = { x: mx[nodeId(cols, i + 1, j)], y: my[nodeId(cols, i + 1, j)] };
  const v01 = { x: mx[nodeId(cols, i, j + 1)], y: my[nodeId(cols, i, j + 1)] };
  const v11 = { x: mx[nodeId(cols, i + 1, j + 1)], y: my[nodeId(cols, i + 1, j + 1)] };
  const da = { x: 0.5 * ((v10.x - v00.x) + (v11.x - v01.x)), y: 0.5 * ((v10.y - v00.y) + (v11.y - v01.y)) };
  const db = { x: 0.5 * ((v01.x - v00.x) + (v11.x - v10.x)), y: 0.5 * ((v01.y - v00.y) + (v11.y - v10.y)) };
  return da.x * db.y - da.y * db.x;
}

export function analyzeMesh(mesh) {
  const { cols, rows } = mesh;
  const cells = [];
  const areaValues = [];
  let foldCount = 0;
  let minArea2 = Infinity;
  let minJacobian = Infinity;
  for (let j = 0; j < rows; j += 1) {
    for (let i = 0; i < cols; i += 1) {
      const area2 = cellArea2(mesh, i, j);
      const jac = cellCenterJacobian(mesh, i, j);
      const folded = area2 <= 1e-6 || jac <= 1e-6;
      if (folded) foldCount += 1;
      minArea2 = Math.min(minArea2, area2);
      minJacobian = Math.min(minJacobian, jac);
      areaValues.push(Math.abs(area2));
      cells.push({ i, j, area2, jac, folded });
    }
  }
  return {
    cells,
    foldCount,
    minArea2,
    medianArea2: median(areaValues),
    minJacobian,
    positive: foldCount === 0,
  };
}

/**
 * 辅助线在当前网格下对应的目标规范曲线（折线顶点取网格坐标线位置）。
 * 用于几何误差统计与 UI 叠加。
 */
export function guideTargetPolyline(guide, mesh) {
  const { cols, rows } = mesh;
  const uCoords = mesh.uCoords ?? uniformCoords(cols);
  const vCoords = mesh.vCoords ?? uniformCoords(rows);
  const span = Array.isArray(guide.span) && guide.span.length === 2 ? guide.span : [0, 1];
  const alongCoords = guide.orientation === 'h' ? uCoords : vCoords;
  const positions = [span[0], span[1]];
  for (const t of alongCoords) {
    if (t > span[0] + 1e-9 && t < span[1] - 1e-9) positions.push(t);
  }
  positions.sort((a, b) => a - b);
  const unique = positions.filter((p, i) => i === 0 || Math.abs(p - positions[i - 1]) > 1e-9);
  const canon = unique.map((t) => (guide.orientation === 'h'
    ? { u: t, v: guide.target }
    : { u: guide.target, v: t }));
  const source = canon.map((q) => {
    const m = sampleMesh(mesh, q.u, q.v);
    return { x: m.x, y: m.y };
  });
  return { canon, source };
}

/** 参数化重投影残差（按 sampleGuideConstraints 的规范坐标评估；测试用）。 */
export function guideReprojection(guides, mesh, sampleCount = 96) {
  return guides.map((guide) => {
    const constraints = sampleGuideConstraints(guide, sampleCount);
    if (constraints.length === 0) {
      return { id: guide.id, orientation: guide.orientation, rms: Infinity, max: Infinity, count: 0 };
    }
    const errors = constraints.map((c) => {
      const mapped = sampleMesh(mesh, c.u, c.v);
      return Math.hypot(mapped.x - c.x, mapped.y - c.y);
    });
    return {
      id: guide.id, orientation: guide.orientation,
      rms: rootMeanSquare(errors), max: Math.max(...errors), mean: mean(errors), count: errors.length,
    };
  });
}

/** 每条标注折线到网格对应目标曲线的几何距离（像素），参数化无关。 */
export function guideCurveStats(guides, mesh, sampleCount = 96) {
  return guides.map((guide) => {
    const query = resamplePolyline(guide.points ?? [], sampleCount);
    if (query.length < 2) {
      return { id: guide.id, orientation: guide.orientation, rms: Infinity, max: Infinity, mean: Infinity, count: 0 };
    }
    const poly = guideTargetPolyline(guide, mesh);
    const errors = query.map((q) => {
      let best = Infinity;
      for (let k = 0; k + 1 < poly.source.length; k += 1) {
        const d = distancePointToSegment(
          q.x, q.y,
          poly.source[k].x, poly.source[k].y,
          poly.source[k + 1].x, poly.source[k + 1].y,
        );
        if (d < best) best = d;
      }
      return best;
    });
    return {
      id: guide.id, orientation: guide.orientation,
      rms: rootMeanSquare(errors), max: Math.max(...errors), mean: mean(errors), count: errors.length,
    };
  });
}

/** 汇总冲突判定。 */
export function evaluateSolution({
  guides, imageWidth, imageHeight, analysis, guideStats, validation,
}) {
  const errors = [...(validation?.errors ?? [])];
  const warnings = [...(validation?.warnings ?? [])];
  const diag = Math.hypot(imageWidth || 1, imageHeight || 1) || 1;
  const rmsHard = Math.max(5, diag * 0.006);
  const rmsWarn = Math.max(1.5, diag * 0.002);

  for (const stat of guideStats ?? []) {
    if (!Number.isFinite(stat.rms)) {
      errors.push(`辅助线 ${stat.id} 标注点数不足，无法约束`);
      continue;
    }
    if (stat.rms > rmsHard) {
      errors.push(`辅助线 ${stat.id} 曲线贴合残差 RMS=${stat.rms.toFixed(1)}px（硬阈值 ${rmsHard.toFixed(1)}px）：`
        + '标注之间或与平滑弯曲模型冲突，无法在不折叠图面的情况下同时拉直');
    } else if (stat.rms > rmsWarn) {
      warnings.push(`辅助线 ${stat.id} 残差偏大 RMS=${stat.rms.toFixed(1)}px（建议检查是否描错线）`);
    }
    if (stat.max > rmsHard * 2.5) {
      errors.push(`辅助线 ${stat.id} 最大偏差 ${stat.max.toFixed(1)}px，存在明显矛盾标注`);
    }
  }

  if (analysis && analysis.foldCount > 0) {
    errors.push(`网格有 ${analysis.foldCount} 个单元翻转（有向面积/雅可比非正）：横纵约束冲突或弯曲超出模型范围`);
  }
  if (analysis && Number.isFinite(analysis.minArea2) && analysis.medianArea2 > 0
    && analysis.minArea2 < 0.15 * analysis.medianArea2 && analysis.foldCount === 0) {
    warnings.push('部分网格单元面积远小于均值，局部压缩严重，建议检查标注或降低网格密度');
  }
  if ((guides?.length ?? 0) === 0) {
    warnings.push('没有辅助线：当前为恒等映射，未做弯曲校正');
  }

  return { ok: errors.length === 0, errors, warnings, thresholds: { rmsHard, rmsWarn } };
}

// ---- 折叠屏障 Gauss-Newton 精修（仅在解存在折叠单元时调用） ----

function areaBarrierRows(mesh, analysis, settings) {
  const { cols, rows: gridRows } = mesh;
  const floor = 0.3 * (analysis.medianArea2 || 1);
  const weight = settings.barrierWeight ?? 3;
  const barrierRows = [];
  for (let j = 0; j < gridRows; j += 1) {
    for (let i = 0; i < cols; i += 1) {
      const ids = [
        nodeId(cols, i, j), nodeId(cols, i + 1, j),
        nodeId(cols, i + 1, j + 1), nodeId(cols, i, j + 1),
      ];
      barrierRows.push({
        value(z) {
          let area2 = 0;
          const xs = ids.map((id) => z[2 * id]);
          const ys = ids.map((id) => z[2 * id + 1]);
          for (let k = 0; k < 4; k += 1) {
            const nxt = (k + 1) % 4;
            area2 += xs[k] * ys[nxt] - ys[k] * xs[nxt];
          }
          const violation = Math.max(0, floor - area2);
          return weight * violation;
        },
        jacobian(z) {
          let area2 = 0;
          const xs = ids.map((id) => z[2 * id]);
          const ys = ids.map((id) => z[2 * id + 1]);
          for (let k = 0; k < 4; k += 1) {
            const nxt = (k + 1) % 4;
            area2 += xs[k] * ys[nxt] - ys[k] * xs[nxt];
          }
          if (area2 >= floor) return [];
          const entries = [];
          for (let k = 0; k < 4; k += 1) {
            const prev = (k + 3) % 4;
            const nxt = (k + 1) % 4;
            entries.push({ k: 2 * ids[k], w: -weight * (ys[nxt] - ys[prev]) });
            entries.push({ k: 2 * ids[k] + 1, w: -weight * (xs[prev] - xs[nxt]) });
          }
          return entries;
        },
      });
    }
  }
  return barrierRows;
}

function objectiveValue(linearRows, barrierRows, z) {
  let total = 0;
  for (const row of linearRows) {
    const f = dotEntries(row.entries, z) - row.b;
    total += f * f;
  }
  for (const row of barrierRows) {
    const f = row.value(z);
    total += f * f;
  }
  return total;
}

/**
 * 用面积屏障对已求解网格做少量 GN 迭代，尝试消除折叠。
 * 线性行系统与 solveMesh 使用同一套引导对齐系统。
 */
export function refineWithFoldGuard(mesh, guides, imageWidth, imageHeight, settings = {}) {
  const s = { ...DEFAULT_SETTINGS, ...settings };
  const system = buildGuideSystem(guides, imageWidth, imageHeight, s);
  const n = system.n;
  let z = meshToZ(mesh);
  const initialAnalysis = analyzeMesh(mesh);
  const barrierRows = areaBarrierRows(mesh, initialAnalysis, s);
  const gnIterations = s.guardIterations ?? 6;
  const stats = { iterations: 0, acceptedSteps: 0, initialFolds: initialAnalysis.foldCount, finalFolds: initialAnalysis.foldCount };

  for (let iter = 0; iter < gnIterations; iter += 1) {
    const gnRows = [];
    for (const row of system.rows) {
      const current = dotEntries(row.entries, z);
      gnRows.push({ entries: row.entries, b: row.b - current });
    }
    for (const brow of barrierRows) {
      const f = brow.value(z);
      const jac = brow.jacobian(z);
      if (jac.length > 0) gnRows.push({ entries: jac, b: -f });
    }
    const step = solveLeastSquares(gnRows, n, { tolerance: 1e-8, maxIterations: 400 });
    const delta = step.z;
    const oldObjective = objectiveValue(system.rows, barrierRows, z);
    let alpha = 1;
    let accepted = false;
    for (let line = 0; line < 6; line += 1) {
      const candidate = new Float64Array(n);
      for (let k = 0; k < n; k += 1) candidate[k] = z[k] + alpha * delta[k];
      const candidateObjective = objectiveValue(system.rows, barrierRows, candidate);
      if (Number.isFinite(candidateObjective) && candidateObjective <= oldObjective * (1 + 1e-10)) {
        z = candidate;
        accepted = true;
        stats.acceptedSteps += 1;
        break;
      }
      alpha *= 0.5;
    }
    stats.iterations += 1;
    if (!accepted) break;
  }

  const refined = zToMesh(z, system);
  const analysis = analyzeMesh(refined);
  stats.finalFolds = analysis.foldCount;
  return { mesh: refined, analysis, stats };
}
