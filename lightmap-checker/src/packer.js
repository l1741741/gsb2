// 离线排样器（零依赖、确定性）。
//
// 模型：
//  - 每个合法实例对应一个「内容盒」island.contentWidth × contentHeight（纹素），
//    轮廓以统一比例映射在盒内（见 schema.js），排样器绝不缩放内容；
//  - config.paddingTexels 是内容盒之间、内容盒与图幅边缘之间的净间隔 P；
//  - 货架式排样 + 跨货架最佳适配（best-fit shelf），允许 0/90° 旋转；
//  - 货架高度在首个 item 放入时固定，后续 item 不得高于货架，保证货架间永不重叠；
//  - 超过 maxSheets 的实例记为 sheet-capacity；任何方向都超出可用区的记为
//    too-large-for-atlas。未排下的实例不会被压缩或丢弃到静默状态。

const EPS = 1e-9;

function compareEntries(a, b) {
  const ai = a.island;
  const bi = b.island;
  const amax = Math.max(ai.contentWidth, ai.contentHeight);
  const bmax = Math.max(bi.contentWidth, bi.contentHeight);
  if (bmax !== amax) return bmax - amax;
  const areaA = ai.contentWidth * ai.contentHeight;
  const areaB = bi.contentWidth * bi.contentHeight;
  if (areaB !== areaA) return areaB - areaA;
  return a.instance.id < b.instance.id ? -1 : a.instance.id > b.instance.id ? 1 : 0;
}

/** 该岛允许的摆放方向（0° 与 90°；正方形旋转无意义）。 */
export function orientationOptions(island, config) {
  const w = island.contentWidth;
  const h = island.contentHeight;
  const options = [{ rot: 0, width: w, height: h }];
  if (config.allowRotation && Math.abs(w - h) > EPS) {
    options.push({ rot: 90, width: h, height: w });
  }
  return options;
}

function makePlacement(entry, sheetIndex, orientation, x, y) {
  return {
    instanceId: entry.instance.id,
    moduleId: entry.module.id,
    label: entry.instance.label,
    sheetIndex,
    packRotationDeg: orientation.rot,
    x,
    y,
    width: orientation.width,
    height: orientation.height,
  };
}

/** 在单张图幅内排样一批实例；返回本张 placement、货架状态、剩余与超大项。 */
export function packSheet(items, sheetIndex, config) {
  const P = config.paddingTexels;
  const AW = config.atlasWidth;
  const AH = config.atlasHeight;
  const usableW = AW - 2 * P; // 新货架从 x=P 起，内容右缘最多到 AW-P
  const usableH = AH - 2 * P;

  /** @type {Array<{y:number,height:number,cursorX:number}>} */
  const shelves = [];
  const placements = [];
  const leftover = [];
  const tooLarge = [];

  for (const entry of items) {
    const options = orientationOptions(entry.island, config);
    const fitsAtlas = options.some((o) => o.width <= usableW + EPS && o.height <= usableH + EPS);
    if (!fitsAtlas) {
      const dims = options.map((o) => `${o.width}×${o.height}@${o.rot}°`).join(' / ');
      tooLarge.push({
        entry,
        reason: 'too-large-for-atlas',
        detail: `内容盒尺寸（${dims} 纹素）超过图幅可用区 ${usableW}×${usableH}（图幅 ${AW}×${AH}，单侧间隔 ${P}）`,
      });
      continue;
    }

    // 1) 已存在的货架：选水平剩余最小（最紧）且高度不超过货架固定高度的方向
    let best = null;
    for (let si = 0; si < shelves.length; si += 1) {
      const shelf = shelves[si];
      for (let oi = 0; oi < options.length; oi += 1) {
        const o = options[oi];
        if (o.height > shelf.height + EPS) continue; // 货架高度固定，避免与下方货架重叠
        if (shelf.cursorX + o.width > AW - P + EPS) continue;
        const horizontalLeft = AW - P - (shelf.cursorX + o.width);
        // 评分：水平越紧越好；并列时优先早货架、0° 方向（结果确定性）
        const score = horizontalLeft * 1000 + si * 10 + oi;
        const candidate = { shelfIndex: si, optionIndex: oi, option: o, x: shelf.cursorX, y: shelf.y, score };
        if (best === null || candidate.score < best.score) best = candidate;
      }
    }

    if (best) {
      const shelf = shelves[best.shelfIndex];
      const o = best.option;
      placements.push(makePlacement(entry, sheetIndex, o, best.x, best.y));
      shelf.cursorX = best.x + o.width + P;
      continue;
    }

    // 2) 新开货架：纵向位置接在最后一个货架之后；选高度更小的方向以节省纵向空间
    const newY = shelves.length === 0 ? P : shelves[shelves.length - 1].y + shelves[shelves.length - 1].height + P;
    let chosen = null;
    options.forEach((o, oi) => {
      if (o.width <= usableW + EPS && newY + o.height <= AH - P + EPS) {
        const rank = o.height * 1000 + oi; // 矮的优先，同高取靠前方向
        if (chosen === null || rank < chosen.rank) chosen = { option: o, optionIndex: oi, rank };
      }
    });

    if (chosen) {
      const o = chosen.option;
      shelves.push({ y: newY, height: o.height, cursorX: P + o.width + P });
      placements.push(makePlacement(entry, sheetIndex, o, P, newY));
    } else {
      leftover.push(entry);
    }
  }

  return { sheetIndex, shelves, placements, leftover, tooLarge };
}

/**
 * 跨图幅排样。
 * @returns {{sheets: Array, unplaced: Array<{instanceId,moduleId,reason,detail}>}}
 */
export function packInstances(entries, config) {
  const sorted = [...entries].sort(compareEntries);
  const sheets = [];
  let pending = sorted;
  const unplaced = [];

  // sheetIndex 使用「已产出的图幅序号」，保证 result.sheets 下标与 sheetNumber-1 一致；
  // 一张图幅若没有任何排下项（例如全部实例都超大），不产出空图幅记录。
  for (let slot = 0; slot < config.maxSheets && pending.length > 0; slot += 1) {
    const sheetIndex = sheets.length;
    const result = packSheet(pending, sheetIndex, config);
    if (result.placements.length > 0) {
      sheets.push({
        sheetIndex,
        sheetNumber: sheets.length + 1,
        shelves: result.shelves,
        placements: result.placements,
      });
    }
    for (const t of result.tooLarge) {
      unplaced.push({
        instanceId: t.entry.instance.id,
        moduleId: t.entry.module.id,
        label: t.entry.instance.label,
        reason: t.reason,
        detail: t.detail,
      });
    }
    pending = result.leftover;
  }

  for (const entry of pending) {
    unplaced.push({
      instanceId: entry.instance.id,
      moduleId: entry.module.id,
      label: entry.instance.label,
      reason: 'sheet-capacity',
      detail: `已用满 ${config.maxSheets} 张 ${config.atlasWidth}×${config.atlasHeight} 图幅（间隔 ${config.paddingTexels} 纹素），该实例在排样器中找不到位置；未做任何缩放或压缩`,
    });
  }

  return { sheets, unplaced };
}

/** 统计单张图幅的占用情况（内容盒并集外接范围 + 面积和）。 */
export function summarizeSheet(sheet, config) {
  let maxX = 0;
  let maxY = 0;
  let area = 0;
  for (const p of sheet.placements) {
    maxX = Math.max(maxX, p.x + p.width);
    maxY = Math.max(maxY, p.y + p.height);
    area += p.width * p.height;
  }
  return {
    sheetNumber: sheet.sheetNumber,
    islandCount: sheet.placements.length,
    usedWidth: Number(maxX.toFixed(2)),
    usedHeight: Number(maxY.toFixed(2)),
    contentArea: Number(area.toFixed(2)),
    areaUsage: Number((area / (config.atlasWidth * config.atlasHeight)).toFixed(4)),
  };
}
