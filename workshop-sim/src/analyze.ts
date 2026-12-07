/**
 * 配方依赖分析：
 * - 把“配方消耗的物料由哪个配方产出”建成有向图，枚举环（配方互相依赖）。
 * - 对每个环判断环内物料在输入中是否有期初/到货等外部启动注入；
 *   若没有任何可用原料启动，给出输入中的相关配方编号与受影响订单。
 * - 汇总终态仍未开始的订单及缺料/争料原因，供报告反查。
 */
import type {
  SimInput,
  CycleInfo,
  CycleEdge,
  AnalysisResult,
  MaterialBalanceRow,
  OrderReport,
  RecipeId,
} from './types.ts';

const MAX_CYCLES = 200;

/** 枚举有向图中的全部初等环：以环内排序最小的节点为起点，按旋转规范化去重。 */
function enumerateCycles(adj: Map<RecipeId, RecipeId[]>): RecipeId[][] {
  const nodes = [...adj.keys()].sort();
  const indexOf = new Map(nodes.map((n, i) => [n, i]));
  const cycles: RecipeId[][] = [];
  const seen = new Set<string>();

  const canonicalKey = (path: RecipeId[]): string => {
    const minNode = [...path].sort()[0];
    const minIdx = path.indexOf(minNode);
    return [...path.slice(minIdx), ...path.slice(0, minIdx)].join('→');
  };

  for (let s = 0; s < nodes.length; s++) {
    const start = nodes[s];
    const path: RecipeId[] = [start];
    const visited = new Set<RecipeId>([start]);

    const dfs = (node: RecipeId): void => {
      if (cycles.length >= MAX_CYCLES) return;
      for (const next of adj.get(node) ?? []) {
        if (!adj.has(next)) continue;
        if (next === start) {
          const key = canonicalKey(path);
          if (!seen.has(key)) {
            seen.add(key);
            cycles.push([...path]);
          }
        } else if (!visited.has(next) && (indexOf.get(next) ?? -1) >= s) {
          // 只沿排序不小于起点的节点扩展，保证每个环只从其最小节点枚举一次。
          visited.add(next);
          path.push(next);
          dfs(next);
          path.pop();
          visited.delete(next);
        }
      }
    };
    dfs(start);
  }
  return cycles;
}

export function analyzeDependencies(
  input: SimInput,
  materialRows: MaterialBalanceRow[],
  orders: OrderReport[],
): AnalysisResult {
  const recipes = input.recipes;
  const recipeIds = recipes.map((r) => r.id);

  // 物料 -> 产出它的配方列表（一种物料可能有多个配方产出）。
  const producersOf = new Map<string, RecipeId[]>();
  for (const r of recipes) {
    const list = producersOf.get(r.output.material) ?? [];
    list.push(r.id);
    producersOf.set(r.output.material, list);
  }

  // 邻接表：R -> P 表示 R 消耗的某物料由 P 产出。附带边明细。
  const adj = new Map<RecipeId, CycleEdge[]>();
  for (const r of recipes) adj.set(r.id, []);
  for (const r of recipes) {
    for (const material of Object.keys(r.inputs)) {
      const producers = producersOf.get(material) ?? [];
      for (const p of producers) {
        adj.get(r.id)!.push({ fromRecipeId: r.id, consumesMaterial: material, producerRecipeId: p });
      }
    }
  }

  // 供环枚举使用的纯节点邻接（去重）。
  const adjNodes = new Map<RecipeId, RecipeId[]>();
  for (const id of recipeIds) {
    adjNodes.set(id, [...new Set((adj.get(id) ?? []).map((e) => e.producerRecipeId))]);
  }
  const rawCycles = enumerateCycles(adjNodes);

  const rowByMaterial = new Map(materialRows.map((r) => [r.material, r]));

  const cycles: CycleInfo[] = rawCycles.map((path) => {
    const cycleSet = new Set(path);
    // 环上的边（只保留环内目标）。
    const edges: CycleEdge[] = [];
    const cycleMaterials = new Set<string>();
    for (const rid of path) {
      for (const e of adj.get(rid) ?? []) {
        if (cycleSet.has(e.producerRecipeId)) {
          edges.push(e);
          cycleMaterials.add(e.consumesMaterial);
          cycleMaterials.add(recipes.find((r) => r.id === e.producerRecipeId)!.output.material);
        }
      }
    }
    // 环内物料 = 环上配方的产出物料。
    const producedInCycle = new Set<string>();
    for (const rid of path) {
      const r = recipes.find((x) => x.id === rid)!;
      producedInCycle.add(r.output.material);
    }

    const externalSeedSupply: Record<string, number> = {};
    const finalCycleStock: Record<string, number> = {};
    const outsideProducers: Record<string, RecipeId[]> = {};
    let hasExternalSeed = false;
    let hasFinalStock = false;
    for (const m of producedInCycle) {
      const row = rowByMaterial.get(m);
      const seed = (row?.initial ?? 0) + (row?.arrivals ?? 0);
      const finalStock = row?.finalOnHand ?? 0;
      externalSeedSupply[m] = seed;
      finalCycleStock[m] = finalStock;
      if (seed > 0) hasExternalSeed = true;
      if (finalStock > 0) hasFinalStock = true;
      const outside = (producersOf.get(m) ?? []).filter((p) => !cycleSet.has(p));
      if (outside.length > 0) outsideProducers[m] = outside;
    }

    const affectedOrderIds = orders
      .filter((o) => cycleSet.has(o.recipeId) && (o.status === 'waiting' || o.status === 'ready'))
      .map((o) => o.id);

    const recipeLabel = path.map((id) => {
      const r = recipes.find((x) => x.id === id);
      return r?.name ? `${id}（${r.name}）` : id;
    }).join(' ↔ ');
    const materialLabel = [...producedInCycle].join('、');
    const outsideNote = Object.keys(outsideProducers).length > 0
      ? ` 注意：${Object.entries(outsideProducers).map(([m, ps]) => `物料 ${m} 另有环外配方 ${ps.join('、')} 可产出，若为其排产并供料可能破环`).join('；')}。`
      : '';

    // 环内物料既无期初/到货注入，期末也无库存（说明没有任何一环被启动过），
    // 即为“配方互相依赖且没有任何可用原料启动”的死锁。
    const deadlocked = !hasExternalSeed && !hasFinalStock;

    const summary = deadlocked
      ? `配方环 ${recipeLabel} 互相依赖：环内物料 ${materialLabel} 在输入中没有任何期初库存或到货注入（期初+到货均为 0），推演期末库存也为 0，环上没有任何一轮被启动，因此没有可用原料打破循环。相关配方编号：${path.join('、')}。受影响订单：${affectedOrderIds.join('、') || '无（输入中没有对应订单）'}。${outsideNote}`
      : `配方环 ${recipeLabel} 存在互相依赖，但环内物料 ${materialLabel} 有外部注入/库存（期初+到货 ${JSON.stringify(externalSeedSupply)}），理论上可从有料的一环启动。${outsideNote}`;

    return {
      recipeIds: path,
      edges,
      cycleMaterials: [...producedInCycle],
      externalSeedSupply,
      finalCycleStock,
      outsideProducers,
      deadlocked,
      affectedOrderIds,
      summary,
    };
  });

  const deadlockedCycles = cycles.filter((c) => c.deadlocked);

  const blockedOrders: AnalysisResult['blockedOrders'] = orders
    .filter((o) => o.status === 'waiting' || o.status === 'ready')
    .map((o) => ({
      orderId: o.id,
      seq: o.seq,
      recipeId: o.recipeId,
      placedAt: o.placedAt,
      reason: o.reason,
      missing: o.missing,
      ...(o.contentionWinnerId ? { contentionWinnerId: o.contentionWinnerId } : {}),
    }));

  const notes: string[] = [];
  if (cycles.length === 0) {
    notes.push('配方依赖图中未发现循环依赖；未开工订单均为物料不足或工位排队导致。');
  } else {
    notes.push(`发现 ${cycles.length} 个配方依赖环，其中 ${deadlockedCycles.length} 个在当前输入下无启动原料（死锁）。`);
  }
  if (cycles.length >= MAX_CYCLES) notes.push(`依赖环数量达到枚举上限 ${MAX_CYCLES}，结果可能不完整。`);
  if (blockedOrders.length > 0) {
    notes.push(`终态有 ${blockedOrders.length} 张订单未完成：${blockedOrders.map((o) => o.orderId).join('、')}，逐单原因见订单反查。`);
  }

  return { cycles, deadlockedCycles, blockedOrders, notes };
}
