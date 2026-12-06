/**
 * 从场景数值直接导出 CSV 行。
 *
 * 所有导出数值都来自 computeField 生成的同一份 cells / lampFields，
 * 预览、悬停与导出共用这一层，避免界面与文件出现不同口径。
 */

export const EXPORT_COLUMNS = Object.freeze([
  'surface_id',
  'surface_label',
  'column',
  'row',
  'u_m',
  'v_m',
  'world_x_m',
  'world_y_m',
  'world_z_m',
  'total_lux',
  'unsupported_lamps',
  'lamp_ids_cd',
  'lamp_values_lux',
  'lamp_distances_m',
  'lamp_vertical_deg',
  'lamp_horizontal_deg',
  'lamp_incidence_deg',
]);

function round(value, digits = 6) {
  if (!Number.isFinite(value)) return '';
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function csvText(value) {
  const text = String(value ?? '');
  if (text.includes(',') || text.includes('"') || text.includes('\n') || text.includes('\r')) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

function unsupportedLampIds(cell) {
  if (cell.unsupported.length === 0) return '';
  return cell.unsupported.map((component) => component.lamp.id).join(';');
}

/**
 * 为单个采样格生成一行导出数据。
 * 多灯列使用分号分隔，顺序固定为场景中的灯具顺序。
 */
export function cellToRecord(field, cell, scene) {
  const ordering = scene.lamps.filter((lamp) => lamp.enabled).map((lamp) => lamp.id);
  const byId = new Map(cell.components.map((component) => [component.lamp.id, component]));
  return {
    surface_id: field.surface.id,
    surface_label: field.surface.label,
    column: cell.column,
    row: cell.row,
    u_m: round(cell.u),
    v_m: round(cell.v),
    world_x_m: round(cell.point[0]),
    world_y_m: round(cell.point[1]),
    world_z_m: round(cell.point[2]),
    total_lux: round(cell.total),
    unsupported_lamps: unsupportedLampIds(cell),
    lamp_ids_cd: ordering.join(';'),
    lamp_values_lux: ordering.map((id) => round(byId.get(id)?.lux ?? 0)).join(';'),
    lamp_distances_m: ordering.map((id) => round(byId.get(id)?.distance ?? '')).join(';'),
    lamp_vertical_deg: ordering.map((id) => {
      const value = byId.get(id)?.verticalDeg;
      return value === null || value === undefined ? '' : round(value, 4);
    }).join(';'),
    lamp_horizontal_deg: ordering.map((id) => {
      const value = byId.get(id)?.horizontalDeg;
      return value === null || value === undefined ? '' : round(value, 4);
    }).join(';'),
    lamp_incidence_deg: ordering.map((id) => {
      const value = byId.get(id)?.incidenceDeg;
      return value === null || value === undefined ? '' : round(value, 4);
    }).join(';'),
  };
}

export function recordsToCsv(records) {
  const lines = [];
  lines.push(EXPORT_COLUMNS.map(csvText).join(','));
  for (const record of records) {
    lines.push(EXPORT_COLUMNS.map((column) => csvText(record[column])).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * 导出台面全部采样格。filter 可选：'all' | 'total' | lampId。
 * 无论当前预览视图是什么，导出都包含全部灯的数值列与合成值。
 */
export function exportFieldCsv(field, scene) {
  const records = field.cells.map((cell) => cellToRecord(field, cell, scene));
  return recordsToCsv(records);
}

/**
 * 单点复算信息：给定采样格，列出入射距离、角度、光强、余弦和照度。
 * 供界面悬停面板与文档复算使用。
 */
export function cellExplanation(cell, scene) {
  const ordering = scene.lamps.filter((lamp) => lamp.enabled).map((lamp) => lamp.id);
  const byId = new Map(cell.components.map((component) => [component.lamp.id, component]));
  return ordering.map((id) => {
    const component = byId.get(id);
    if (!component) return null;
    return {
      lampId: id,
      tableName: component.lamp.tableName,
      supported: component.supported,
      distance: component.distance,
      verticalDeg: component.verticalDeg,
      horizontalDeg: component.horizontalDeg,
      intensity: component.intensity,
      incidenceDeg: component.incidenceDeg,
      cosine: component.cosine,
      multiplier: component.lamp.multiplier,
      lux: component.lux,
      message: component.message,
    };
  });
}
