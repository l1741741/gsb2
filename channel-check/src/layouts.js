// 声道布局与映射规则。
// 关键纪律：没有布局标签的码流一律标记 UNKNOWN，绝不替用户猜一个布局写回；
// 静音/能量特征也不参与声道身份判断（例如不能把静音声道自动当成 LFE）。

export class LayoutError extends Error {}

// WAVE channel mask 位定义（Microsoft 扬声器位置表）。
export const SPEAKER_BITS = [
  { bit: 0x1, token: 'FL', name: '前置左 Front Left' },
  { bit: 0x2, token: 'FR', name: '前置右 Front Right' },
  { bit: 0x4, token: 'FC', name: '中置 Front Center' },
  { bit: 0x8, token: 'LFE', name: '低频效果 LFE / Subwoofer' },
  { bit: 0x10, token: 'BL', name: '后置左 Back Left' },
  { bit: 0x20, token: 'BR', name: '后置右 Back Right' },
  { bit: 0x40, token: 'FLC', name: '前置宽左 Front Left of Center' },
  { bit: 0x80, token: 'FRC', name: '前置宽右 Front Right of Center' },
  { bit: 0x100, token: 'BC', name: '后置中 Back Center' },
  { bit: 0x200, token: 'SL', name: '环绕左 Side Left' },
  { bit: 0x400, token: 'SR', name: '环绕右 Side Right' },
  { bit: 0x800, token: 'TC', name: '顶部中 Top Center' },
  { bit: 0x1000, token: 'TFL', name: '顶部前置左 Top Front Left' },
  { bit: 0x2000, token: 'TFC', name: '顶部前置中 Top Front Center' },
  { bit: 0x4000, token: 'TFR', name: '顶部前置右 Top Front Right' },
  { bit: 0x8000, token: 'TBL', name: '顶部后置左 Top Back Left' },
  { bit: 0x10000, token: 'TBC', name: '顶部后置中 Top Back Center' },
  { bit: 0x20000, token: 'TBR', name: '顶部后置右 Top Back Right' },
];

const TOKEN_BY_BIT = new Map(SPEAKER_BITS.map((s) => [s.bit, s.token]));
const BIT_BY_TOKEN = new Map(SPEAKER_BITS.map((s) => [s.token, s.bit]));
export const KNOWN_TOKENS = new Set(SPEAKER_BITS.map((s) => s.token));

// 命名布局：声道顺序按 WAVE 规范“掩码位由低到高”排列，这也是带掩码文件的存储顺序。
export const NAMED_LAYOUTS = {
  mono: ['FC'],
  stereo: ['FL', 'FR'],
  '5.1': ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR'],
  '5.1-side': ['FL', 'FR', 'FC', 'LFE', 'SL', 'SR'],
  '7.1': ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR', 'SL', 'SR'],
};

export function maskOfOrder(order) {
  let mask = 0;
  for (const token of order) {
    const bit = BIT_BY_TOKEN.get(token);
    if (bit === undefined) throw new LayoutError(`未知扬声器位置 ${token}`);
    mask |= bit;
  }
  return mask >>> 0;
}

// 把 channel mask 翻译成按位序排列的位置 token 列表；遇到未定义的高位用 BITxx 占位。
export function orderFromMask(mask) {
  const order = [];
  const unknownBits = [];
  for (let i = 0; i < 32; i += 1) {
    const bit = 1 << i;
    if ((mask & bit) === 0) continue;
    const token = TOKEN_BY_BIT.get(bit);
    if (token) {
      order.push(token);
    } else {
      const placeholder = `BIT${i}`;
      order.push(placeholder);
      unknownBits.push(placeholder);
    }
  }
  return { order, unknownBits };
}

// 解释文件自带的布局信息。
// 返回 { status, order, namedLayout, channelMask, unknownBits, note }
export function interpretDeclaredLayout(numChannels, channelMask) {
  if (channelMask === null || channelMask === 0) {
    return {
      status: 'UNKNOWN',
      order: null,
      namedLayout: null,
      channelMask: null,
      unknownBits: [],
      note: '码流不带布局标签（基础 fmt 或掩码为 0），声道顺序未知，必须由 --order/--map 显式声明',
    };
  }
  const { order, unknownBits } = orderFromMask(channelMask);
  if (order.length !== numChannels) {
    return {
      status: 'MASK_MISMATCH',
      order: null,
      namedLayout: null,
      channelMask,
      unknownBits,
      note: `掩码声明 ${order.length} 个位置但文件有 ${numChannels} 个声道，标签与码流不一致，按未知布局处理`,
    };
  }
  const namedLayout = matchNamedLayout(order);
  if (unknownBits.length > 0) {
    return {
      status: 'MASK_WITH_UNKNOWN_BITS',
      order,
      namedLayout,
      channelMask,
      unknownBits,
      note: `掩码含本工具不认识的位置位：${unknownBits.join(', ')}；已知部分按位序解释，重排需用 --map 显式给出`,
    };
  }
  return {
    status: namedLayout ? 'NAMED' : 'CUSTOM',
    order,
    namedLayout,
    channelMask,
    unknownBits: [],
    note: namedLayout
      ? `文件自带标签匹配命名布局 ${namedLayout}`
      : '文件自带标签为非标准命名组合，按掩码位序解释',
  };
}

function matchNamedLayout(order) {
  for (const [name, tokens] of Object.entries(NAMED_LAYOUTS)) {
    if (tokens.length === order.length && tokens.every((t, i) => t === order[i])) return name;
  }
  return null;
}

// --order FL,FR,FC,LFE,BL,BR：声明“文件中第 1..N 个声道依次是什么位置”。
export function parseOrder(text) {
  const order = text.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (order.length === 0) throw new LayoutError('--order 内容为空');
  const seen = new Set();
  for (const token of order) {
    if (!KNOWN_TOKENS.has(token)) {
      throw new LayoutError(`--order 含未知扬声器位置 ${token}（已知：${[...KNOWN_TOKENS].join(' ')}）`);
    }
    if (seen.has(token)) throw new LayoutError(`--order 中位置 ${token} 重复`);
    seen.add(token);
  }
  return order;
}

// --map 0=FR,1=FL,...：显式给出“源声道序号 -> 目标位置”。序号从 0 开始。
export function parseMap(text) {
  const entries = [];
  for (const piece of text.split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\d+)\s*=\s*([A-Za-z0-9]+)$/.exec(piece);
    if (!m) {
      throw new LayoutError(`--map 片段 "${piece}" 格式错误，应为 序号=位置，例如 0=FR,1=FL`);
    }
    const index = Number(m[1]);
    const token = m[2].toUpperCase();
    if (!KNOWN_TOKENS.has(token)) {
      throw new LayoutError(`--map 含未知扬声器位置 ${token}（已知：${[...KNOWN_TOKENS].join(' ')}）`);
    }
    entries.push([index, token]);
  }
  if (entries.length === 0) throw new LayoutError('--map 内容为空');
  return entries;
}

// 解析源文件的声道顺序：优先显式声明，其次文件标签；都没有就 UNKNOWN 报错。
export function resolveSourceOrder(wav, layout, { order, map }) {
  if (order) {
    if (order.length !== wav.numChannels) {
      throw new LayoutError(
        `--order 声明 ${order.length} 个声道，但文件有 ${wav.numChannels} 个`,
      );
    }
    return { sourceOrder: order, declaredBy: 'order-flag' };
  }
  if (map) {
    return { sourceOrder: null, declaredBy: 'map-flag' };
  }
  if (layout.status === 'NAMED' || layout.status === 'CUSTOM') {
    return { sourceOrder: layout.order, declaredBy: 'file-mask' };
  }
  throw new LayoutError(
    `源文件布局未知（${layout.status}），不能猜测。请用 --order 声明文件声道顺序，或用 --map 逐声道指定`,
  );
}

// 生成重排计划并做完整校验。
// 返回 { targetOrder, assignment: [{sourceIndex, token}], sourceMask, targetMask, targetNamedLayout }
export function buildRemapPlan(wav, layout, flags) {
  const targetName = flags.target || layout.namedLayout;
  if (!targetName || !NAMED_LAYOUTS[targetName]) {
    throw new LayoutError(
      `需要明确的目标布局 --target（可选：${Object.keys(NAMED_LAYOUTS).join(', ')}）`,
    );
  }
  const targetOrder = NAMED_LAYOUTS[targetName];
  if (targetOrder.length !== wav.numChannels) {
    throw new LayoutError(
      `目标布局 ${targetName} 有 ${targetOrder.length} 个声道，与文件 ${wav.numChannels} 个声道不符`,
    );
  }

  let assignment;
  if (flags.map) {
    assignment = planFromMap(flags.map, wav.numChannels, targetOrder);
  } else {
    const { sourceOrder } = resolveSourceOrder(wav, layout, flags);
    assignment = planFromOrder(sourceOrder, targetOrder);
  }

  return {
    targetName,
    targetOrder,
    assignment,
    targetMask: maskOfOrder(targetOrder),
  };
}

function planFromOrder(sourceOrder, targetOrder) {
  const indexByToken = new Map(sourceOrder.map((token, i) => [token, i]));
  const problems = [];
  const assignment = targetOrder.map((token) => {
    const sourceIndex = indexByToken.get(token);
    if (sourceIndex === undefined) problems.push(`源声明缺少目标位置 ${token}`);
    return { token, sourceIndex: sourceIndex ?? -1 };
  });
  const targetSet = new Set(targetOrder);
  for (const token of sourceOrder) {
    if (!targetSet.has(token)) problems.push(`源声明中的 ${token} 在目标布局中不存在（会被丢弃，已拒绝）`);
  }
  if (problems.length) throw new LayoutError(problems.join('；'));
  return assignment;
}

function planFromMap(entries, numChannels, targetOrder) {
  const usedIndices = new Set();
  const usedTokens = new Set();
  const byToken = new Map();
  const errors = [];

  for (const [index, token] of entries) {
    if (index < 0 || index >= numChannels) {
      errors.push(`源声道序号越界：${index}（文件只有 ${numChannels} 个声道，合法序号 0–${numChannels - 1}）`);
      continue;
    }
    if (usedIndices.has(index)) errors.push(`源声道 ${index} 被重复指定`);
    if (usedTokens.has(token)) errors.push(`目标位置 ${token} 被重复指定`);
    usedIndices.add(index);
    usedTokens.add(token);
    byToken.set(token, index);
  }

  const assignment = targetOrder.map((token) => {
    const sourceIndex = byToken.has(token) ? byToken.get(token) : -1;
    if (sourceIndex === -1) errors.push(`目标位置 ${token} 没有对应的源声道（漏声道）`);
    return { token, sourceIndex };
  });

  const targetSet = new Set(targetOrder);
  for (const [index, token] of entries) {
    if (index >= 0 && index < numChannels && !targetSet.has(token)) {
      errors.push(`映射中的位置 ${token} 不属于目标布局（源声道 ${index} 无处安放）`);
    }
  }

  if (errors.length) throw new LayoutError(errors.join('；'));
  return assignment;
}
